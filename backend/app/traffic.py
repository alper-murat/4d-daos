from __future__ import annotations

import math
from dataclasses import dataclass, replace

import numpy as np
import shapely
from shapely.geometry import Point, Polygon

from .airspace import band_for_flight_level
from .models import EconomicsSummary, FlightPathResult, HazardSlice
from .physics import local_km_to_lonlat, lonlat_to_local_km
from .risk import (
    pc_from_expected_impacts,
    rate_at_distance,
    round_pc,
    slice_impact_rate_per_min,
)
from .scenarios import FlightSeed, ScenarioDefinition


FL_TO_METERS = 30.48  # 1 Flight Level (100 ft) = 30.48 m
FUEL_PRICE_USD_PER_KG = 0.85
CO2_KG_PER_KG_FUEL = 3.16
DELAY_COST_USD_PER_MIN = 105.0


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def _conflict_runs(path: list[list[float]], analyze) -> tuple[list[list[list[float]]], bool]:
    """Where a filed route meets the closures, as _route sees it: the stretches inside a slice
    or, if it never enters one, those carrying most of its risk near one. Each stretch runs from
    halfway to the sample before it to halfway to the one after. Also: was it inside a slice?"""
    rates, dts, inside = analyze(path)
    idx = np.flatnonzero(inside)
    is_inside = idx.size > 0
    if not is_inside:
        contrib = rates * dts
        peak = float(contrib.max()) if contrib.size else 0.0
        if peak <= 0.0:
            return [], False
        idx = np.flatnonzero(contrib >= 0.1 * peak)
    runs: list[tuple[int, int]] = []
    start = prev = int(idx[0])
    for i in map(int, idx[1:]):
        if i != prev + 1:
            runs.append((start, prev))
            start = i
        prev = i
    runs.append((start, prev))

    def mid(a: int, b: int) -> list[float]:
        return [
            round((path[a][0] + path[b][0]) / 2, 4),
            round((path[a][1] + path[b][1]) / 2, 4),
            round((path[a][2] + path[b][2]) / 2, 1),
            round((path[a][3] + path[b][3]) / 2, 2),
        ]

    n = len(path)
    out = []
    for a, b in runs:
        seg = [mid(a - 1, a) if a > 0 else list(path[a])]
        seg.extend(list(path[i]) for i in range(a, b + 1))
        seg.append(mid(b, b + 1) if b + 1 < n else list(path[b]))
        out.append(seg)
    return out, is_inside


def _smoothstep(s: float) -> float:
    c = max(0.0, min(1.0, s))
    return c * c * (3.0 - 2.0 * c)


def _eval_ramped_fl(
    base_fl: int,
    t_min: float,
    vertical_ramp: tuple[int, float, float] | None,
) -> float:
    if vertical_ramp is None:
        return float(base_fl)
    target_fl, t_c_start, t_c_end = vertical_ramp
    climb_start = t_c_start - 7.0
    climb_end = t_c_start - 1.5
    desc_start = t_c_end + 2.0
    desc_end = t_c_end + 8.0

    if t_min <= climb_start or t_min >= desc_end:
        return float(base_fl)
    if t_min < climb_end:
        s = _smoothstep((t_min - climb_start) / max(1e-6, climb_end - climb_start))
        return base_fl + s * (target_fl - base_fl)
    if t_min <= desc_start:
        return float(target_fl)
    s = _smoothstep((t_min - desc_start) / max(1e-6, desc_end - desc_start))
    return target_fl + s * (base_fl - target_fl)


def _sample_route_4d(
    flight: FlightSeed,
    fl: int,
    origin_lat: float,
    origin_lon: float,
    detour_offset_km: tuple[float, float] | None = None,
    conflict_prog: float = 0.5,
    speed_factor: float = 1.0,
    vertical_ramp: tuple[int, float, float] | None = None,
    step_min: int = 2,
) -> tuple[list[list[float]], float]:
    """Sample flight path over T=0..60 min with smooth C1 lateral curves & 3D climb/descent ramps."""
    total_km = max(120.0, _haversine_km(flight.orig_lat, flight.orig_lon, flight.dest_lat, flight.dest_lon))
    duration_min = total_km / (flight.speed_km_min * speed_factor)

    ox, oy = lonlat_to_local_km(flight.orig_lon, flight.orig_lat, origin_lat, origin_lon)
    dx, dy = lonlat_to_local_km(flight.dest_lon, flight.dest_lat, origin_lat, origin_lon)

    p_a = max(0.04, conflict_prog - 0.24)
    p_b = min(0.96, conflict_prog + 0.24)

    pts: list[list[float]] = []
    xy_curved: list[tuple[float, float]] = []
    xy_base: list[tuple[float, float]] = []

    for t_min in range(0, 61, step_min):
        prog = (t_min - flight.start_min) / duration_min
        if prog < 0.0 or prog > 1.0:
            continue
        bx = float(ox + prog * (dx - ox))
        by = float(oy + prog * (dy - oy))
        if detour_offset_km is not None and p_a < prog < p_b:
            u = (prog - p_a) / max(1e-6, p_b - p_a)
            w = math.sin(math.pi * u) ** 2
            px = bx + w * detour_offset_km[0]
            py = by + w * detour_offset_km[1]
        else:
            px, py = bx, by

        inst_fl = _eval_ramped_fl(fl, float(t_min), vertical_ramp)
        alt_m = round(inst_fl * FL_TO_METERS, 1)
        lon, lat = local_km_to_lonlat(px, py, origin_lat, origin_lon)
        pts.append([round(float(lon), 4), round(float(lat), 4), alt_m, float(t_min)])
        xy_curved.append((px, py))
        xy_base.append((bx, by))

    extra_km = 0.0
    if detour_offset_km is not None and len(xy_curved) >= 2:
        curved_len = sum(
            math.hypot(xy_curved[i + 1][0] - xy_curved[i][0], xy_curved[i + 1][1] - xy_curved[i][1])
            for i in range(len(xy_curved) - 1)
        )
        base_len = sum(
            math.hypot(xy_base[i + 1][0] - xy_base[i][0], xy_base[i + 1][1] - xy_base[i][1])
            for i in range(len(xy_base) - 1)
        )
        extra_km = max(0.0, curved_len - base_len)

    return pts, extra_km


def _build_holding_path_4d(
    flight: FlightSeed,
    origin_lat: float,
    origin_lon: float,
    t_hold_start: float,
    hold_min: float,
    retreat_min: float = 0.0,
) -> list[list[float]]:
    """Vector the aircraft back along its track, hold in a racetrack, then resume.

    At t_hold_start the aircraft turns back for `retreat_min` (moving the holding fix away
    from the debris), orbits for `hold_min`, flies back to where it turned, and resumes the
    airway. Total delay = hold_min + 2 * retreat_min.
    """
    total_km = max(120.0, _haversine_km(flight.orig_lat, flight.orig_lon, flight.dest_lat, flight.dest_lon))
    duration_min = total_km / flight.speed_km_min
    alt_m = round(flight.cruise_fl * FL_TO_METERS, 1)

    ox, oy = lonlat_to_local_km(flight.orig_lon, flight.orig_lat, origin_lat, origin_lon)
    dx, dy = lonlat_to_local_km(flight.dest_lon, flight.dest_lat, origin_lat, origin_lon)
    seg_len = max(1.0, math.hypot(float(dx - ox), float(dy - oy)))
    ux = float((dx - ox) / seg_len)
    uy = float((dy - oy) / seg_len)
    nx = -uy
    ny = ux
    speed_prog_per_min = 1.0 / duration_min

    prog_turn = max(0.0, min(1.0, (t_hold_start - flight.start_min) / duration_min))
    prog_fix = prog_turn - retreat_min * speed_prog_per_min  # may lie behind the route start
    t_fix = t_hold_start + retreat_min
    t_hold_end = t_fix + hold_min
    t_back = t_hold_end + retreat_min
    delay_min = hold_min + 2.0 * retreat_min

    pts: list[list[float]] = []
    for t_min in range(0, 61, 1):
        t = float(t_min)
        if t <= t_hold_start:
            prog = (t - flight.start_min) / duration_min
            if prog < 0.0 or prog > 1.0:
                continue
            px = float(ox + prog * (dx - ox))
            py = float(oy + prog * (dy - oy))
        elif t < t_fix:  # turned back, flying away from the debris
            prog = prog_turn - (t - t_hold_start) * speed_prog_per_min
            px = float(ox + prog * (dx - ox))
            py = float(oy + prog * (dy - oy))
        elif t < t_hold_end:  # racetrack at the holding fix (1 orbit / 6 min)
            ax = float(ox + prog_fix * (dx - ox))
            ay = float(oy + prog_fix * (dy - oy))
            theta = ((t - t_fix) / 6.0) * 2.0 * math.pi
            local_along = 16.0 * (math.cos(theta) - 1.0)
            local_perp = 9.0 * math.sin(theta)
            px = ax + local_along * ux + local_perp * nx
            py = ay + local_along * uy + local_perp * ny
        elif t < t_back:  # back to the turn point
            prog = prog_fix + (t - t_hold_end) * speed_prog_per_min
            px = float(ox + prog * (dx - ox))
            py = float(oy + prog * (dy - oy))
        else:  # resume the airway, delayed
            prog = (t - delay_min - flight.start_min) / duration_min
            if prog < 0.0 or prog > 1.0:
                continue
            px = float(ox + prog * (dx - ox))
            py = float(oy + prog * (dy - oy))

        lon, lat = local_km_to_lonlat(px, py, origin_lat, origin_lon)
        pts.append([round(float(lon), 4), round(float(lat), 4), alt_m, t])

    return pts


class SliceRiskField:
    """Impact rate along 4D flight paths from a set of hazard slices (model in risk.py).

    fragment_weight is how many real fragments each simulated one stands for: 1 for the
    plan, less for a run with more fragments than the plan (the independent safety check).
    """

    def __init__(
        self,
        slices: list[HazardSlice],
        origin_lat: float,
        origin_lon: float,
        fragment_weight: float = 1.0,
    ) -> None:
        self.origin_lat = origin_lat
        self.origin_lon = origin_lon
        # (time_min, band_id) -> [(polygon in local km, slice, impact rate / min inside)]
        self.index: dict[tuple[int, str], list[tuple[Polygon, HazardSlice, float]]] = {}
        for sl in slices:
            if len(sl.polygon_lonlat) < 3:
                continue
            lons = np.array([p[0] for p in sl.polygon_lonlat], dtype=np.float64)
            lats = np.array([p[1] for p in sl.polygon_lonlat], dtype=np.float64)
            xk, yk = lonlat_to_local_km(lons, lats, origin_lat, origin_lon)
            poly_km = Polygon(np.column_stack([xk, yk]))
            if not poly_km.is_valid:
                poly_km = poly_km.buffer(0)
            rate_in = fragment_weight * slice_impact_rate_per_min(
                sl.active_fragments, sl.area_km2, sl.lower_m, sl.upper_m
            )
            self.index.setdefault((sl.time_min, sl.band_id), []).append((poly_km, sl, rate_in))

    def analyze(self, path_4d: list[list[float]]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Per-point impact rate (1/min), minutes each point stands for, and inside-a-slice flag."""
        n = len(path_4d)
        rates = np.zeros(n)
        dts = np.zeros(n)
        inside = np.zeros(n, dtype=bool)
        if n == 0:
            return rates, dts, inside
        arr = np.asarray(path_4d, dtype=np.float64)
        t = arr[:, 3]
        if n >= 2:
            dts[:-1] = np.diff(t)
            dts[-1] = dts[-2]
        else:
            dts[0] = 2.0
        xk, yk = lonlat_to_local_km(arr[:, 0], arr[:, 1], self.origin_lat, self.origin_lon)

        groups: dict[tuple[int, str], list[int]] = {}
        for i in range(n):
            band = band_for_flight_level(int(round(arr[i, 2] / FL_TO_METERS)))
            # Slices cover [t, t+2): use the slice that is active at this instant
            t_snap = min(60, max(0, int(t[i] // 2) * 2))
            groups.setdefault((t_snap, band.band_id), []).append(i)

        for key, idxs in groups.items():
            entries = self.index.get(key)
            if not entries:
                continue
            ia = np.asarray(idxs, dtype=np.int64)
            pts = shapely.points(xk[ia], yk[ia])
            for poly_km, sl, rate_in in entries:
                d_km = shapely.distance(poly_km, pts)
                inside[ia] |= d_km <= 0.0
                rates[ia] += rate_at_distance(rate_in, d_km, sl.conformal_margin_km)
        return rates, dts, inside

    def expected_impacts(self, path_4d: list[list[float]]) -> float:
        rates, dts, _ = self.analyze(path_4d)
        return float(np.sum(rates * dts))


@dataclass(frozen=True)
class _RouteChoice:
    status: str
    reroute_type: str
    note: str
    path: list[list[float]]
    delay_min: float
    fuel_kg: float
    pc: float
    unmitigated_pc: float


def _position_at(path: list[list[float]], t_min: float) -> tuple[float, float, float] | None:
    """Where a 4D path is at t_min, or None before it starts / after it ends."""
    if not path or t_min < path[0][3] or t_min > path[-1][3]:
        return None
    for a, b in zip(path, path[1:]):
        if a[3] <= t_min <= b[3]:
            f = 0.0 if b[3] == a[3] else (t_min - a[3]) / (b[3] - a[3])
            return (a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2]))
    return None


def _level_change_after(path: list[list[float]], t0_min: float, new_alt_m: float, ramp_min: float = 4.0) -> list[list[float]]:
    """The same route, changing level from t0_min (over ramp_min) and holding the new one."""
    out: list[list[float]] = []
    start = _position_at(path, t0_min)
    from_alt = start[2] if start is not None else path[0][2]
    for lon, lat, alt, t in path:
        if t > t0_min:
            f = min(1.0, (t - t0_min) / ramp_min)
            alt = round(from_alt + f * (new_alt_m - from_alt), 1)
        out.append([lon, lat, alt, t])
    return out


def paths_agree_until(a: list[list[float]], b: list[list[float]], t_end_min: float) -> bool:
    """True if two 4D paths are the same (within 2 km and 100 ft) at every minute before t_end_min."""
    if not a or not b:
        return False
    t = math.floor(min(a[0][3], b[0][3]))
    while t < t_end_min:
        pa, pb = _position_at(a, t), _position_at(b, t)
        if (pa is None) != (pb is None):
            return False
        if pa is not None and pb is not None:
            kx = 111.32 * math.cos(math.radians(pa[1]))
            if math.hypot((pa[0] - pb[0]) * kx, (pa[1] - pb[1]) * 110.57) > 2.0 or abs(pa[2] - pb[2]) > 30.0:
                return False
        t += 1
    return True


def evaluate_traffic_and_economics(
    scenario: ScenarioDefinition,
    slices: list[HazardSlice],
    static_polygon_lonlat: list[list[float]],
    static_area_km2: float,
    flights_override: list[FlightSeed] | None = None,
    risk_threshold_pc: float = 1e-7,
    plan_lead_min: float = 0.0,
    replan: tuple[float, list[HazardSlice]] | None = None,
) -> tuple[list[FlightPathResult], EconomicsSummary]:
    """Route every flight around the 4D slices and score it against the static closure.

    plan_lead_min is how long before T+0 the plan is made (a reentry forecast made ahead
    of the window). Flights that have not departed by then can still be held on the ground.

    replan = (replan_at_min, initial_slices): the plan was first made on initial_slices and
    re-issued at replan_at_min as `slices` (a reentry once its breakup is seen). Each flight
    keeps its first route unless the route planned on the re-issued volumes is the same
    up to replan_at_min.
    """
    origin_lat = scenario.summary.breakup_lat
    origin_lon = scenario.summary.breakup_lon

    static_poly = Polygon(static_polygon_lonlat) if len(static_polygon_lonlat) >= 3 else None

    risk_field = SliceRiskField(slices, origin_lat, origin_lon)
    _analyze_path = risk_field.analyze
    replan_at = replan[0] if replan is not None else 0.0
    initial_field = SliceRiskField(replan[1], origin_lat, origin_lon) if replan is not None else None
    occupied_initial: set[tuple[int, int, int, int]] = set()

    # Track occupied 4D RVSM cells (t_bin_4m, fl_10, gx_20km, gy_20km) to separate rerouted aircraft
    occupied_rvsm_slots: set[tuple[int, int, int, int]] = set()

    def _slot_keys_for_path(path_4d: list[list[float]]) -> set[tuple[int, int, int, int]]:
        keys: set[tuple[int, int, int, int]] = set()
        for lon, lat, alt_m, t_min in path_4d:
            xk, yk = lonlat_to_local_km(lon, lat, origin_lat, origin_lon)
            fl_bucket = int(round(alt_m / FL_TO_METERS / 10.0)) * 10
            keys.add((int(t_min // 4), fl_bucket, int(float(xk) // 20), int(float(yk) // 20)))
        return keys

    def _level_change_after_replan(
        flight: FlightSeed, first: _RouteChoice, kept: _RouteChoice
    ) -> _RouteChoice | None:
        here = _position_at(first.path, replan_at)
        if here is None:
            return None
        cur_fl = int(round(here[2] / FL_TO_METERS))
        eastbound = ((flight.dest_lon - flight.orig_lon + 180.0) % 360.0 - 180.0) >= 0.0
        levels = [310, 330, 350, 370, 390, 410, 430] if eastbound else [300, 320, 340, 360, 380, 400, 420]
        cur_band = band_for_flight_level(cur_fl).band_id
        for cand_fl in sorted(
            (fl for fl in levels if band_for_flight_level(fl).band_id != cur_band),
            key=lambda fl: (abs(fl - cur_fl), 0 if fl > cur_fl else 1),
        ):
            cand = _level_change_after(first.path, replan_at, cand_fl * FL_TO_METERS)
            rates, dts, inside = _analyze_path(cand)
            pc = pc_from_expected_impacts(float(np.sum(rates * dts)))
            if not inside.any() and pc < risk_threshold_pc:
                return replace(
                    kept,
                    status="REROUTED" if first.status == "CLEAR" else first.status,
                    reroute_type="VERTICAL_STEP" if first.reroute_type == "NONE" else first.reroute_type,
                    note=f"{first.note}; re-cleared to FL{cand_fl} at the T+{replan_at:g} re-plan",
                    path=cand,
                    pc=pc,
                    delay_min=first.delay_min + 0.8,
                    fuel_kg=first.fuel_kg + abs(cand_fl - cur_fl) * 1.15,
                )
        return None

    def _route(
        flight: FlightSeed,
        orig_path: list[list[float]],
        static_blocked: bool,
        burn_kg_km: float,
        analyze,
        occupied: set[tuple[int, int, int, int]],
    ) -> _RouteChoice:
        """Pick the least disruptive way to keep one flight below the target on one plan."""

        def evaluate(path_4d: list[list[float]]) -> tuple[bool, float]:
            """(safe?, computed Pc). Safe = never enters a hazard slice and Pc < threshold."""
            rates, dts, inside = analyze(path_4d)
            pc = pc_from_expected_impacts(float(np.sum(rates * dts)))
            return (not bool(inside.any())) and pc < risk_threshold_pc, pc

        rates, dts, inside = analyze(orig_path)
        unmitigated_pc = pc_from_expected_impacts(float(np.sum(rates * dts)))
        inside_idx = np.flatnonzero(inside)

        if inside_idx.size == 0 and unmitigated_pc < risk_threshold_pc:
            daos_status = "CLEAR"
            reroute_type = "NONE"
            reroute_note = (
                "Filed route already passes clear of the debris"
                if static_blocked
                else "Outside the hazard area"
            )
            daos_path = orig_path
            daos_delay_min = 0.0
            daos_fuel_kg = 0.0
            flight_risk_pc = unmitigated_pc
        else:
            # Where the original path is in trouble: inside a slice, or else the stretch
            # that contributes most of its residual risk near a slice edge
            if inside_idx.size:
                problem_idx = inside_idx
            else:
                contrib = rates * dts
                problem_idx = np.flatnonzero(contrib >= 0.1 * float(contrib.max()))
            problem_t = [orig_path[int(i)][3] for i in problem_idx]
            t_c_start = min(problem_t)
            t_c_end = max(problem_t)

            # Shortest signed longitude delta, so dateline crossings keep the right RVSM parity
            eastbound = ((flight.dest_lon - flight.orig_lon + 180.0) % 360.0 - 180.0) >= 0.0
            rvsm_levels = (
                [310, 330, 350, 370, 390, 410, 430]
                if eastbound
                else [300, 320, 340, 360, 380, 400, 420]
            )
            # Order RVSM candidates by proximity to current cruise FL (prefer step-up first)
            ordered_fls = sorted(
                [
                    c_fl
                    for c_fl in rvsm_levels
                    if band_for_flight_level(c_fl).band_id
                    != band_for_flight_level(flight.cruise_fl).band_id
                ],
                key=lambda c_fl: (abs(c_fl - flight.cruise_fl), 0 if c_fl > flight.cruise_fl else 1),
            )

            def _vertical_candidate(cand_fl: int) -> list[list[float]]:
                cand_path, _ = _sample_route_4d(
                    flight,
                    flight.cruise_fl,
                    origin_lat,
                    origin_lon,
                    vertical_ramp=(cand_fl, t_c_start, t_c_end),
                    step_min=1,
                )
                return cand_path

            # Candidate 1: Smooth 3D Step-Climb / Step-Descent Ramp with RVSM deconfliction
            best_vertical: tuple[int, list[list[float]], float] | None = None
            for cand_fl in ordered_fls:
                cand_path = _vertical_candidate(cand_fl)
                if len(cand_path) < 2:
                    continue
                ok, pc = evaluate(cand_path)
                if ok:
                    slots = _slot_keys_for_path(cand_path)
                    if not (slots & occupied):
                        best_vertical = (cand_fl, cand_path, pc)
                        occupied.update(slots)
                        break

            # Fallback if all free RVSM slots collided with another reroute: ignore slot lock
            if best_vertical is None:
                for cand_fl in ordered_fls:
                    cand_path = _vertical_candidate(cand_fl)
                    if len(cand_path) < 2:
                        continue
                    ok, pc = evaluate(cand_path)
                    if ok:
                        best_vertical = (cand_fl, cand_path, pc)
                        break

            if best_vertical is not None:
                cand_fl, daos_path, flight_risk_pc = best_vertical
                daos_status = "REROUTED"
                reroute_type = "VERTICAL_STEP"
                direction = "Climb" if cand_fl > flight.cruise_fl else "Descend"
                reroute_note = f"{direction} FL{flight.cruise_fl}→FL{cand_fl} to pass the debris"
                daos_delay_min = 0.8
                daos_fuel_kg = abs(cand_fl - flight.cruise_fl) * 1.15
            else:
                # Candidate 1B: Speed-Control ("Time-Shift") Rerouting (±6–10% cruise speed)
                best_speed: tuple[float, list[list[float]], float] | None = None
                for spd_fac in (1.06, 0.94, 1.10, 0.90):
                    cand_path, _ = _sample_route_4d(
                        flight,
                        flight.cruise_fl,
                        origin_lat,
                        origin_lon,
                        speed_factor=spd_fac,
                        step_min=1,
                    )
                    if len(cand_path) < 2:
                        continue
                    ok, pc = evaluate(cand_path)
                    if ok:
                        best_speed = (spd_fac, cand_path, pc)
                        break

                if best_speed is not None:
                    spd_fac, daos_path, flight_risk_pc = best_speed
                    daos_status = "REROUTED"
                    reroute_type = "SPEED_SHIFT"
                    pct = int(round((spd_fac - 1.0) * 100))
                    if pct > 0:
                        reroute_note = f"Speed +{pct}% to pass ahead of the debris"
                        daos_delay_min = 0.0
                        daos_fuel_kg = round(38.0 * (burn_kg_km / 2.8), 1)
                    else:
                        reroute_note = f"Speed {pct}% to pass behind the debris"
                        daos_delay_min = round(abs(pct) * 0.45, 1)
                        daos_fuel_kg = round(18.0 * (burn_kg_km / 2.8), 1)
                else:
                    # Candidate 2: Smooth C1 Curved Lateral Detour (sin^2 bell)
                    total_km = max(
                        120.0, _haversine_km(flight.orig_lat, flight.orig_lon, flight.dest_lat, flight.dest_lon)
                    )
                    duration_min = total_km / flight.speed_km_min
                    mid_conflict_t = float(np.mean(problem_t))
                    conflict_prog = min(0.82, max(0.18, (mid_conflict_t - flight.start_min) / duration_min))

                    ox, oy = lonlat_to_local_km(flight.orig_lon, flight.orig_lat, origin_lat, origin_lon)
                    dx, dy = lonlat_to_local_km(flight.dest_lon, flight.dest_lat, origin_lat, origin_lon)
                    seg_len = max(1.0, math.hypot(float(dx - ox), float(dy - oy)))
                    nx = float(-(dy - oy) / seg_len)
                    ny = float((dx - ox) / seg_len)

                    best_lateral: tuple[float, list[list[float]], float, float] | None = None
                    for offset_mag in (45.0, 80.0, 120.0, 165.0, 220.0, 300.0):
                        for sign in (1.0, -1.0):
                            cand_path, extra_km = _sample_route_4d(
                                flight,
                                flight.cruise_fl,
                                origin_lat,
                                origin_lon,
                                detour_offset_km=(nx * offset_mag * sign, ny * offset_mag * sign),
                                conflict_prog=conflict_prog,
                                step_min=1,
                            )
                            if len(cand_path) < 2:
                                continue
                            ok, pc = evaluate(cand_path)
                            if ok and (best_lateral is None or extra_km < best_lateral[2]):
                                best_lateral = (offset_mag * sign, cand_path, extra_km, pc)
                        if best_lateral is not None:
                            break

                    if best_lateral is not None:
                        off_km, daos_path, extra_km, flight_risk_pc = best_lateral
                        daos_status = "REROUTED"
                        reroute_type = "LATERAL_DETOUR"
                        side = "left" if off_km > 0 else "right"
                        reroute_note = f"{abs(off_km):.0f} km detour to the {side} (+{extra_km:.0f} km flown)"
                        daos_delay_min = round(extra_km / flight.speed_km_min, 1)
                        daos_fuel_kg = round(extra_km * burn_kg_km, 1)
                    else:
                        # Fallback: vector away along the track, hold, then resume once the
                        # corridor is safe. Candidates are tried in order of total delay.
                        hold_base = min(22.0, float(len(problem_idx) * 3.0 + 4.0))
                        candidates = sorted(
                            {
                                (min(60.0, hold_base + extra) + 2.0 * retreat, min(60.0, hold_base + extra), retreat, lead)
                                for extra in (0.0, 10.0, 20.0, 35.0)
                                for retreat in (0.0, 8.0, 16.0)
                                for lead in (4.0, 12.0, 24.0)
                            }
                        )
                        best_hold: tuple[float, float, float, list[list[float]]] | None = None
                        least_bad: tuple[float, float, float, list[list[float]]] | None = None

                        # Not yet airborne when the plan is made: hold it on the ground (no
                        # fuel burn) before considering airborne holds
                        best_ground: tuple[float, float, list[list[float]]] | None = None
                        if flight.start_min > -plan_lead_min:
                            for ground_min in (6.0, 12.0, 20.0, 30.0, 45.0):
                                cand_path, _ = _sample_route_4d(
                                    replace(flight, start_min=flight.start_min + ground_min),
                                    flight.cruise_fl,
                                    origin_lat,
                                    origin_lon,
                                    step_min=1,
                                )
                                if len(cand_path) < 2:
                                    continue
                                ok, pc = evaluate(cand_path)
                                if ok:
                                    best_ground = (pc, ground_min, cand_path)
                                    break
                                if least_bad is None or pc < least_bad[0]:
                                    least_bad = (pc, ground_min, 0.0, cand_path)

                        for _delay, hold_min, retreat, lead in ([] if best_ground else candidates):
                            cand_path = _build_holding_path_4d(
                                flight, origin_lat, origin_lon, max(0.0, t_c_start - lead), hold_min, retreat
                            )
                            if len(cand_path) < 2:
                                continue
                            ok, pc = evaluate(cand_path)
                            if ok:
                                best_hold = (pc, hold_min, retreat, cand_path)
                                break
                            if least_bad is None or pc < least_bad[0]:
                                least_bad = (pc, hold_min, retreat, cand_path)

                        daos_status = "HELD"
                        reroute_type = "HOLD_RELEASE"
                        is_ground = False
                        if best_ground is not None:
                            flight_risk_pc, hold_min, daos_path = best_ground
                            retreat = 0.0
                            is_ground = True
                            reroute_note = f"Ground hold {hold_min:.0f} min at {flight.origin}"
                        elif best_hold is not None:
                            flight_risk_pc, hold_min, retreat, daos_path = best_hold
                            reroute_note = f"Hold {hold_min:.0f} min until FL{flight.cruise_fl} reopens"
                            if retreat > 0:
                                reroute_note = f"Turn back {retreat:.0f} min, then h" + reroute_note[1:]
                        elif least_bad is not None and least_bad[0] < unmitigated_pc:
                            flight_risk_pc, hold_min, retreat, daos_path = least_bad
                            reroute_note = (
                                f"Best hold ({hold_min:.0f} min) is still above the Pc target: needs controller action"
                            )
                        else:
                            # Nothing beats the filed route: keep it and flag it, never pick a worse path
                            flight_risk_pc, hold_min, retreat, daos_path = unmitigated_pc, 0.0, 0.0, orig_path
                            reroute_note = "No option meets the Pc target: needs controller action"
                        daos_delay_min = hold_min + 2.0 * retreat
                        daos_fuel_kg = 0.0 if is_ground else (hold_min + 2.0 * retreat) * 6.5 * burn_kg_km * 0.55

        return _RouteChoice(
            daos_status, reroute_type, reroute_note, daos_path, daos_delay_min, daos_fuel_kg, flight_risk_pc, unmitigated_pc
        )

    results: list[FlightPathResult] = []
    static_blocked_count = 0
    daos_clear_count = 0
    daos_rerouted_count = 0
    daos_held_count = 0
    risk_violations = 0

    total_delay_saved_min = 0.0
    total_fuel_saved_kg = 0.0
    max_risk_pc = 0.0

    active_flights = flights_override if flights_override is not None else scenario.flights

    for flight in active_flights:
        orig_path, _ = _sample_route_4d(flight, flight.cruise_fl, origin_lat, origin_lon)
        if len(orig_path) < 2:
            continue

        burn_kg_km = 6.5 if flight.is_widebody else 2.8
        static_blocked = False
        if static_poly is not None:
            for pt in orig_path:
                if static_poly.contains(Point(pt[0], pt[1])):
                    static_blocked = True
                    break

        static_status = "BLOCKED" if static_blocked else "CLEAR"
        if static_blocked:
            static_blocked_count += 1
            static_delay_min = 42.0
            static_fuel_kg = 220.0 * burn_kg_km
        else:
            static_delay_min = 0.0
            static_fuel_kg = 0.0

        if replan is None:
            choice = _route(flight, orig_path, static_blocked, burn_kg_km, _analyze_path, occupied_rvsm_slots)
        else:
            # What the forecast plan gave the flight, and what it gets if planned on the
            # re-issued volumes. It can only take the second if the two agree up to the re-plan:
            # nobody can be re-cleared for something they had to start doing before it.
            first = _route(flight, orig_path, static_blocked, burn_kg_km, initial_field.analyze, occupied_initial)
            second = _route(flight, orig_path, static_blocked, burn_kg_km, _analyze_path, occupied_rvsm_slots)
            if second.path == first.path or paths_agree_until(first.path, second.path, replan_at):
                choice = second
                if second.path != first.path:
                    choice = replace(second, note=f"After the T+{replan_at:g} re-plan: {second.note}")
            else:
                # Keep the forecast route, scored on the volumes actually in force
                rates, dts, inside = _analyze_path(first.path)
                choice = replace(first, pc=pc_from_expected_impacts(float(np.sum(rates * dts))))
                if inside.any() or choice.pc >= risk_threshold_pc:
                    # Re-clear it from where it is at the re-plan: a level change is what a
                    # controller can give a flight already committed to its route
                    fixed = _level_change_after_replan(flight, first, choice)
                    choice = fixed or replace(
                        choice,
                        note=(
                            f"{first.note}. Committed before the breakup was seen; on the debris seen "
                            f"it is above the Pc target and no level change clears it: needs controller action"
                        ),
                    )
            rates, dts, _ = _analyze_path(orig_path)
            choice = replace(choice, unmitigated_pc=pc_from_expected_impacts(float(np.sum(rates * dts))))
        daos_status, reroute_type, reroute_note = choice.status, choice.reroute_type, choice.note
        daos_path, daos_delay_min, daos_fuel_kg = choice.path, choice.delay_min, choice.fuel_kg
        flight_risk_pc, unmitigated_pc = choice.pc, choice.unmitigated_pc
        # Why the flight was moved: where its filed route meets the closures in force (or, if
        # it only met the forecast ones, those)
        conflict_paths: list[list[list[float]]] = []
        conflict_inside = False
        if daos_status != "CLEAR":
            conflict_paths, conflict_inside = _conflict_runs(orig_path, _analyze_path)
            if not conflict_paths and initial_field is not None:
                conflict_paths, conflict_inside = _conflict_runs(orig_path, initial_field.analyze)
        if daos_status == "CLEAR":
            daos_clear_count += 1
        elif daos_status == "REROUTED":
            daos_rerouted_count += 1
        else:
            daos_held_count += 1

        if flight_risk_pc >= risk_threshold_pc:
            risk_violations += 1
        max_risk_pc = max(max_risk_pc, flight_risk_pc)
        delay_saved = max(0.0, static_delay_min - daos_delay_min)
        fuel_saved = max(0.0, static_fuel_kg - daos_fuel_kg)
        cost_saved = delay_saved * DELAY_COST_USD_PER_MIN + fuel_saved * FUEL_PRICE_USD_PER_KG

        total_delay_saved_min += delay_saved
        total_fuel_saved_kg += fuel_saved

        results.append(
            FlightPathResult(
                callsign=flight.callsign,
                airline=flight.airline,
                aircraft_type=flight.aircraft_type,
                origin=flight.origin,
                destination=flight.destination,
                cruise_fl=flight.cruise_fl,
                static_status=static_status,
                daos_status=daos_status,
                reroute_type=reroute_type,
                reroute_note=reroute_note,
                delay_saved_min=round(delay_saved, 1),
                fuel_saved_kg=round(fuel_saved, 1),
                cost_saved_usd=round(cost_saved, 0),
                original_path_4d=orig_path,
                daos_path_4d=daos_path,
                max_risk_pc=round_pc(flight_risk_pc),
                unmitigated_risk_pc=round_pc(unmitigated_pc),
                reroute_delay_min=round(daos_delay_min, 1),
                reroute_fuel_kg=round(daos_fuel_kg, 1),
                reroute_cost_usd=round(
                    daos_delay_min * DELAY_COST_USD_PER_MIN + daos_fuel_kg * FUEL_PRICE_USD_PER_KG, 0
                ),
                conflict_paths_4d=conflict_paths,
                conflict_inside=conflict_inside,
            )
        )

    # 4D Volume-Hours calculation: km^2 * km_altitude * hours, over the same hour as the static
    # closure. The slices run 0..60 inclusive: the T+60 one covers [60, 62), after the hour, and
    # stays only so flights at the very end are still routed round it. Counting it made the plan
    # a 62-minute hour against a 60-minute static one (the UI's chart and the check stop at 60).
    hour_slices = [sl for sl in slices if sl.time_min < 60]
    volume_hours_static = max(1.0, static_area_km2 * 13.716 * 1.0)
    volume_hours_daos = sum(
        sl.area_km2 * ((sl.upper_m - sl.lower_m) / 1000.0) * (2.0 / 60.0)
        for sl in hour_slices
    )
    volume_hours_saved_pct = max(0.0, min(99.5, 100.0 * (1.0 - volume_hours_daos / volume_hours_static)))

    area_by_time: dict[int, float] = {}
    for sl in hour_slices:
        area_by_time[sl.time_min] = area_by_time.get(sl.time_min, 0.0) + sl.area_km2
    daos_peak_area = max(area_by_time.values()) if area_by_time else 0.0
    daos_avg_area = float(np.mean(list(area_by_time.values()))) if area_by_time else 0.0

    fuel_cost_saved = total_fuel_saved_kg * FUEL_PRICE_USD_PER_KG
    co2_saved_kg = total_fuel_saved_kg * CO2_KG_PER_KG_FUEL
    total_economic_savings = total_delay_saved_min * DELAY_COST_USD_PER_MIN + fuel_cost_saved

    flights_kept_operational = sum(
        1 for f in results if f.static_status == "BLOCKED" and f.daos_status in ("CLEAR", "REROUTED")
    )

    economics = EconomicsSummary(
        total_flights=len(results),
        static_blocked_flights=static_blocked_count,
        daos_clear_flights=daos_clear_count,
        daos_rerouted_flights=daos_rerouted_count,
        daos_held_flights=daos_held_count,
        flights_kept_operational=flights_kept_operational,
        static_area_km2=round(static_area_km2, 1),
        daos_peak_area_km2=round(daos_peak_area, 1),
        daos_avg_area_km2=round(daos_avg_area, 1),
        volume_hours_static=round(volume_hours_static, 1),
        volume_hours_daos=round(volume_hours_daos, 1),
        volume_hours_saved_pct=round(volume_hours_saved_pct, 1),
        delay_minutes_saved=round(total_delay_saved_min, 1),
        fuel_saved_kg=round(total_fuel_saved_kg, 1),
        fuel_cost_saved_usd=round(fuel_cost_saved, 0),
        co2_saved_kg=round(co2_saved_kg, 1),
        total_economic_savings_usd=round(total_economic_savings, 0),
        max_aircraft_risk_pc=round_pc(max_risk_pc),
        risk_violations=risk_violations,
        risk_compliant=risk_violations == 0,
    )
    return results, economics
