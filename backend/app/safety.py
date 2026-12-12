"""Independent safety check of an airspace plan.

The plan (4D volumes and the routes flown around them) comes from one Monte Carlo run,
or from the surrogate. This module re-runs the debris with a new random seed and twice
the fragments, which the plan never saw, and replays three plans against it:

  do_nothing : every flight on its filed route (shows the hazard is real)
  static     : the conventional closure; flights it blocks stay out of the air
  dynamic    : the 4D plan, every flight on the route it was given

For each plan it reports:
  * Pc per flight, re-scored with the same impact model (risk.py) on volumes rebuilt from
    the independent run: does the plan still meet the target on debris it was not built from?
  * flights that a hazardous fragment came within 5 NM horizontally and 1,000 ft
    vertically of (the separation given to another aircraft), sampled every 10 s,
    and the closest such fragment at the same altitude
and, for the plan's own volumes, the share of independent-run fragment positions in
controlled airspace that fell inside the volume in force for their slot and band.

What it does not check: the physics model itself (both runs share it), and a per-flight
Pc of 1e-7 directly. One fragment inside the separation volume for one sample is already
an expected impact of ~1e-5, so the encounter count is a coarse test, and the Pc
comparison relies on the impact model in risk.py.
"""
from __future__ import annotations

import time
from dataclasses import dataclass

import numpy as np
import shapely
from shapely.geometry import Polygon

from .airspace import FL_BANDS, build_4d_hazard_slices
from .models import (
    FlightPathResult,
    NearMiss,
    PlanSafety,
    SafetyCheck,
    SimulationResponse,
    WindLayer,
)
from .physics import (
    _deterministic_seed,
    local_km_to_lonlat,
    lonlat_to_local_km,
    run_monte_carlo_dispersion,
)
from .risk import ALPHA_MISCOVERAGE, pc_from_expected_impacts, round_pc
from .scenarios import ScenarioDefinition
from .traffic import SliceRiskField

CHECK_FRAGMENT_FACTOR = 2
CHECK_SAMPLE_S = 10.0
SEPARATION_H_KM = 9.26  # 5 NM
SEPARATION_V_M = 304.8  # 1,000 ft
SLOT_S = 120.0
CONTAINMENT_TARGET_PCT = round(100.0 * (1.0 - ALPHA_MISCOVERAGE), 1)


@dataclass
class PlanContext:
    """What the plan was built from, so the check can re-run the same event."""

    scenario: ScenarioDefinition
    wind_profile: list[WindLayer]
    wind_speed_multiplier: float
    wind_dir_offset_deg: float
    breakup_alt_km: float
    uncertainty_scale: float
    plan_fragments: int
    release_window_min: float
    risk_threshold_pc: float
    # Set when the plan was re-issued on the breakup actually seen: the check replays that
    # breakup (this many seconds after nominal), not the forecast window
    observed_offset_s: float | None = None


def _band_index(alt_m: np.ndarray) -> np.ndarray:
    out = np.full(alt_m.shape, -1, dtype=np.int64)
    for i, band in enumerate(FL_BANDS):
        out[(out < 0) & (alt_m >= band.lower_m) & (alt_m < band.upper_m)] = i
    return out


def _local_polygon(ring_lonlat: list[list[float]], origin_lat: float, origin_lon: float) -> Polygon:
    arr = np.asarray(ring_lonlat, dtype=np.float64)
    x, y = lonlat_to_local_km(arr[:, 0], arr[:, 1], origin_lat, origin_lon)
    return shapely.make_valid(Polygon(np.column_stack([x, y])))


def _positions_at(
    path_4d: list[list[float]], times_s: np.ndarray, origin_lat: float, origin_lon: float
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Aircraft x, y (km), altitude (m) at each sample time, and whether it is airborne."""
    n = len(times_s)
    if len(path_4d) < 2:
        return np.zeros(n), np.zeros(n), np.zeros(n), np.zeros(n, dtype=bool)
    arr = np.asarray(path_4d, dtype=np.float64)
    t = arr[:, 3] * 60.0
    x, y = lonlat_to_local_km(arr[:, 0], arr[:, 1], origin_lat, origin_lon)
    valid = (times_s >= t[0]) & (times_s <= t[-1])
    return (
        np.interp(times_s, t, x),
        np.interp(times_s, t, y),
        np.interp(times_s, t, arr[:, 2]),
        valid,
    )


def run_safety_check(ctx: PlanContext, sim: SimulationResponse) -> SafetyCheck:
    t0 = time.thread_time()
    summary = ctx.scenario.summary
    origin_lat, origin_lon = summary.breakup_lat, summary.breakup_lon
    check_fragments = CHECK_FRAGMENT_FACTOR * ctx.plan_fragments

    # A seed the plan's run can never have used, so the check sees debris the plan did not
    seed = _deterministic_seed(
        f"{summary.scenario_id}|independent-check",
        ctx.wind_speed_multiplier,
        ctx.wind_dir_offset_deg,
        ctx.breakup_alt_km,
        ctx.uncertainty_scale,
        check_fragments,
        ctx.release_window_min,
        ctx.observed_offset_s,
    )
    phys = run_monte_carlo_dispersion(
        scenario=ctx.scenario,
        wind_profile=ctx.wind_profile,
        wind_speed_multiplier=ctx.wind_speed_multiplier,
        wind_dir_offset_deg=ctx.wind_dir_offset_deg,
        breakup_alt_km=ctx.breakup_alt_km,
        uncertainty_scale=ctx.uncertainty_scale,
        num_fragments=check_fragments,
        seed_override=seed,
        release_window_min=ctx.release_window_min,
        snapshot_interval_s=CHECK_SAMPLE_S,
        observed_offset_s=ctx.observed_offset_s,
    )
    snaps = [s for s in phys.snapshots if s.time_s < 3600.0]

    # 1. Containment: is the independent debris inside the volumes the plan published?
    # A slot and band can hold several volumes (e.g. separate stretches of a reentry track)
    parts: dict[tuple[int, str], list[Polygon]] = {}
    for sl in sim.hazard_slices:
        if len(sl.polygon_lonlat) >= 3:
            parts.setdefault((sl.time_min, sl.band_id), []).append(
                _local_polygon(sl.polygon_lonlat, origin_lat, origin_lon)
            )
    plan_polys = {key: shapely.union_all(polys) for key, polys in parts.items()}
    static_poly = (
        _local_polygon(sim.static_closure_polygon, origin_lat, origin_lon)
        if len(sim.static_closure_polygon) >= 3
        else None
    )
    samples = inside = inside_static = 0
    for snap in snaps:
        slot = int(snap.time_s // SLOT_S) * 2
        band_idx = _band_index(snap.alt_m)
        for b_idx, band in enumerate(FL_BANDS):
            m = band_idx == b_idx
            n = int(np.count_nonzero(m))
            if n == 0:
                continue
            samples += n
            poly = plan_polys.get((slot, band.band_id))
            if poly is not None:
                inside += int(np.count_nonzero(shapely.contains_xy(poly, snap.x_km[m], snap.y_km[m])))
            if static_poly is not None:
                inside_static += int(
                    np.count_nonzero(shapely.contains_xy(static_poly, snap.x_km[m], snap.y_km[m]))
                )

    # 2. Re-score every route with the impact model on volumes rebuilt from the new run
    check_slices, _, _ = build_4d_hazard_slices(
        phys,
        uncertainty_scale=ctx.uncertainty_scale,
        risk_threshold_pc=ctx.risk_threshold_pc,
    )
    field = SliceRiskField(
        check_slices,
        origin_lat,
        origin_lon,
        fragment_weight=ctx.plan_fragments / check_fragments,
    )

    flights: list[FlightPathResult] = sim.flights
    # Unique routes: every filed route, plus the 4D route where it differs
    paths: list[list[list[float]]] = [f.original_path_4d for f in flights]
    dyn_idx: list[int] = []
    for i, f in enumerate(flights):
        if f.daos_path_4d == f.original_path_4d:
            dyn_idx.append(i)
        else:
            dyn_idx.append(len(paths))
            paths.append(f.daos_path_4d)
    expected = np.array([field.expected_impacts(p) for p in paths])

    # 3. Close encounters: closest hazardous fragment within 1,000 ft vertically, every 10 s
    times_s = np.array([s.time_s for s in snaps])
    pos = [_positions_at(p, times_s, origin_lat, origin_lon) for p in paths]
    px = np.array([p[0] for p in pos])
    py = np.array([p[1] for p in pos])
    pz = np.array([p[2] for p in pos])
    pv = np.array([p[3] for p in pos])
    closest = np.full(len(paths), np.inf)
    # Where each route's closest approach happens: sample index and the fragment (x, y, z)
    closest_k = np.full(len(paths), -1, dtype=np.int64)
    closest_frag = np.zeros((len(paths), 3))
    if len(paths):
        for k, snap in enumerate(snaps):
            live = np.flatnonzero(pv[:, k])
            if live.size == 0 or snap.alt_m.size == 0:
                continue
            z_lo = float(pz[live, k].min()) - SEPARATION_V_M
            z_hi = float(pz[live, k].max()) + SEPARATION_V_M
            near_alt = (snap.alt_m >= z_lo) & (snap.alt_m <= z_hi)
            if not np.any(near_alt):
                continue
            fx, fy, fz = snap.x_km[near_alt], snap.y_km[near_alt], snap.alt_m[near_alt]
            same_level = np.abs(pz[live, k][:, None] - fz[None, :]) <= SEPARATION_V_M
            d2 = (px[live, k][:, None] - fx[None, :]) ** 2 + (py[live, k][:, None] - fy[None, :]) ** 2
            d2 = np.where(same_level, d2, np.inf)
            j = d2.argmin(axis=1)
            d = np.sqrt(d2[np.arange(live.size), j])
            better = d < closest[live]
            if np.any(better):
                rows = live[better]
                closest[rows] = d[better]
                closest_k[rows] = k
                closest_frag[rows] = np.column_stack([fx[j[better]], fy[j[better]], fz[j[better]]])

    def _plan(name: str, idx: list[int]) -> PlanSafety:
        e = expected[idx] if idx else np.zeros(0)
        c = closest[idx] if idx else np.zeros(0)
        pcs = np.array([pc_from_expected_impacts(float(v)) for v in e])
        nearest = float(c.min()) if c.size and np.isfinite(c.min()) else None
        return PlanSafety(
            plan=name,  # type: ignore[arg-type]
            flights_flying=len(idx),
            max_pc=round_pc(float(pcs.max())) if pcs.size else 0.0,
            flights_over_target=int(np.count_nonzero(pcs >= ctx.risk_threshold_pc)),
            expected_hits=round_pc(float(e.sum())),
            flights_within_separation=int(np.count_nonzero(c < SEPARATION_H_KM)),
            closest_km=round(nearest, 1) if nearest is not None else None,
        )

    do_nothing = _plan("do_nothing", list(range(len(flights))))
    static = _plan("static", [i for i, f in enumerate(flights) if f.static_status == "CLEAR"])
    dynamic = _plan("dynamic", dyn_idx)

    near_misses: list[NearMiss] = []
    for i, f in enumerate(flights):
        k = int(closest_k[i])
        if not closest[i] < SEPARATION_H_KM or k < 0:
            continue
        lon, lat = local_km_to_lonlat(px[i, k], py[i, k], origin_lat, origin_lon)
        dlon, dlat = local_km_to_lonlat(closest_frag[i, 0], closest_frag[i, 1], origin_lat, origin_lon)
        plan_km = closest[dyn_idx[i]]
        near_misses.append(
            NearMiss(
                callsign=f.callsign,
                time_min=round(float(times_s[k]) / 60.0, 3),
                miss_km=round(float(closest[i]), 2),
                lon=round(float(lon), 4),
                lat=round(float(lat), 4),
                alt_m=round(float(pz[i, k]), 0),
                debris_lon=round(float(dlon), 4),
                debris_lat=round(float(dlat), 4),
                debris_alt_m=round(float(closest_frag[i, 2]), 0),
                plan_status=f.daos_status,
                plan_closest_km=round(float(plan_km), 1) if np.isfinite(plan_km) else None,
            )
        )
    near_misses.sort(key=lambda m: m.miss_km)

    worst = int(np.argmax(expected[dyn_idx])) if dyn_idx else None
    contained_pct = round(100.0 * inside / samples, 1) if samples else 100.0
    return SafetyCheck(
        plan_fragments=ctx.plan_fragments,
        check_fragments=check_fragments,
        sample_interval_s=CHECK_SAMPLE_S,
        fragment_samples=samples,
        contained_pct=contained_pct,
        static_contained_pct=round(100.0 * inside_static / samples, 1) if samples else 100.0,
        containment_target_pct=CONTAINMENT_TARGET_PCT,
        plans=[do_nothing, static, dynamic],
        worst_callsign=flights[worst].callsign if worst is not None else None,
        worst_planned_pc=flights[worst].max_risk_pc if worst is not None else 0.0,
        worst_check_pc=round_pc(pc_from_expected_impacts(float(expected[dyn_idx][worst])))
        if worst is not None
        else 0.0,
        risk_threshold_pc=ctx.risk_threshold_pc,
        passed=dynamic.flights_over_target == 0 and dynamic.flights_within_separation == 0,
        compute_ms=round((time.thread_time() - t0) * 1000.0, 1),
        near_misses=near_misses,
    )


def _fmt_km(v: float | None) -> str:
    return "NONE AT THE SAME LEVEL" if v is None else f"{v:,.0f} KM"


def notam_lines(check: SafetyCheck) -> list[str]:
    """Remarks for the NOTAM text."""
    dyn = next(p for p in check.plans if p.plan == "dynamic")
    verdict = "PASSED" if check.passed else "NOT PASSED"
    return [
        f"   INDEPENDENT CHECK ({check.check_fragments:,} FRAGMENTS, NEW RANDOM SEED): {verdict}.",
        f"   {dyn.flights_within_separation} AIRCRAFT WITHIN 5 NM / 1,000 FT OF DEBRIS "
        f"(CLOSEST {_fmt_km(dyn.closest_km)}), PEAK PC {dyn.max_pc:.2E}, "
        f"{check.contained_pct:.1f}% OF DEBRIS INSIDE THE VOLUMES.",
    ]

