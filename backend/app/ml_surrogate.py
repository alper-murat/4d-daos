from __future__ import annotations

import math
import time
from pathlib import Path
import joblib
import numpy as np
from threadpoolctl import threadpool_limits

from .airspace import (
    BASE_MARGIN_KM,
    FL_BANDS,
    compute_band_reopen_schedule,
    ellipse_polygon_lonlat,
    build_4d_hazard_slices,
    risk_threshold_margin_multiplier,
    static_polygon_from_slices,
)
from .models import DebrisFootprint, DebrisParticleFrame, FragmentEvent, HazardSlice, ScenarioSummary, WindLayer
from . import breakup_model as sbm
from .physics import (
    FRAGMENT_DRAG_COEFF,
    GRAVITY_MS2,
    LAUNCH_DV_MAX_MS,
    LAUNCH_ENGINES,
    atmospheric_density,
    build_footprint,
    launch_fragments,
    local_km_to_lonlat,
    run_monte_carlo_dispersion,
    size_class,
)
from .risk import slice_pc_per_minute
from .scenarios import SCENARIOS, ScenarioDefinition


DATA_DIR = Path(__file__).resolve().parent.parent / "data"
SURROGATE_MODEL_PATH = DATA_DIR / "surrogate_model.joblib"

TIME_GRID_MIN = list(range(0, 62, 2))  # 0, 2, ..., 60 (31 steps)


# Altitude groups the surrogate summarises the wind profile into (m). The top layer matters
# most: the physics holds the highest layer's wind for everything above it, which is where
# light fragments falling from 45-90 km spend much of their descent.
WIND_GROUPS_M = {
    "low": (0.0, 5600.0),
    "jet": (8000.0, 14000.0),
    "upper": (15000.0, 25000.0),
}


def wind_summary_features(
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
) -> list[tuple[float, float]]:
    """Scaled & rotated mean (u, v) in m/s for each WIND_GROUPS_M band, then the top layer."""
    rot_rad = math.radians(wind_dir_offset_deg)
    cos_r = math.cos(-rot_rad)
    sin_r = math.sin(-rot_rad)
    ordered = sorted(wind_profile, key=lambda w: w.alt_m)

    def _rot(u: float, v: float) -> tuple[float, float]:
        u *= wind_speed_multiplier
        v *= wind_speed_multiplier
        return u * cos_r - v * sin_r, u * sin_r + v * cos_r

    out: list[tuple[float, float]] = []
    for lo, hi in WIND_GROUPS_M.values():
        layer = [w for w in ordered if lo <= w.alt_m <= hi]
        if not layer:  # sparse profile: nearest layer to the band centre
            mid = 0.5 * (lo + hi)
            layer = [min(ordered, key=lambda w: abs(w.alt_m - mid))]
        out.append(_rot(float(np.mean([w.u_ms for w in layer])), float(np.mean([w.v_ms for w in layer]))))
    out.append(_rot(ordered[-1].u_ms, ordered[-1].v_ms))
    return out


def track_frame_angle(heading_deg: float) -> float:
    """Math angle (rad, CCW from east) of the vehicle's ground track."""
    return math.radians(90.0 - heading_deg)


def to_track_frame(x: float | np.ndarray, y: float | np.ndarray, phi: float):
    """East/North -> (along-track, left-of-track): a pure rotation by -phi."""
    c, s = math.cos(phi), math.sin(phi)
    return x * c + y * s, -x * s + y * c


def from_track_frame(xa: float | np.ndarray, xl: float | np.ndarray, phi: float):
    """(along-track, left-of-track) -> East/North."""
    c, s = math.cos(phi), math.sin(phi)
    return xa * c - xl * s, xa * s + xl * c


# The surrogate works in the vehicle's along-track frame, so it does not depend on where
# the breakup happens or which way the vehicle flies: one model covers every built-in
# scenario and any dropped pin. Geometry is rotated back to East/North afterwards.
FEATURE_NAMES = [
    "time_min",
    "band_idx",
    "breakup_alt_km",
    "uncertainty_scale",
    "initial_speed_ms",
    "initial_vz_ms",
    "low_wind_along_ms",
    "low_wind_left_ms",
    "jet_wind_along_ms",
    "jet_wind_left_ms",
    "upper_wind_along_ms",
    "upper_wind_left_ms",
    "top_wind_along_ms",
    "top_wind_left_ms",
]


def surrogate_base_features(
    summary: ScenarioSummary,
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
    breakup_alt_km: float,
    uncertainty_scale: float,
) -> list[float]:
    """Per-run features (everything but time and band), winds in the along-track frame."""
    phi = track_frame_angle(summary.heading_deg)
    winds: list[float] = []
    for u, v in wind_summary_features(wind_profile, wind_speed_multiplier, wind_dir_offset_deg):
        along, left = to_track_frame(u, v, phi)
        winds += [float(along), float(left)]
    return [
        float(breakup_alt_km),
        float(uncertainty_scale),
        float(summary.initial_speed_ms),
        float(summary.initial_vz_ms),
        *winds,
    ]


def build_feature_matrix(
    summary: ScenarioSummary,
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
    breakup_alt_km: float,
    uncertainty_scale: float,
) -> np.ndarray:
    base = surrogate_base_features(
        summary, wind_profile, wind_speed_multiplier, wind_dir_offset_deg, breakup_alt_km, uncertainty_scale
    )
    rows = [
        [float(t_min), float(b_idx), *base]
        for t_min in TIME_GRID_MIN
        for b_idx in range(len(FL_BANDS))
    ]
    return np.asarray(rows, dtype=np.float64)


def _fast_particle_preview(
    scenario: ScenarioDefinition,
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
    breakup_alt_km: float,
    uncertainty_scale: float,
    n_particles: int = 150,
    n_footprint: int = 600,
) -> tuple[list[DebrisParticleFrame], list[FragmentEvent], DebrisFootprint]:
    """Coarse rollout of n_footprint fragments: the first n_particles are drawn as 3D debris
    dots (and where each reaches the surface), and every one's touchdown makes the debris
    footprint. The surrogate only runs launch breakups, where every fragment survives, so
    there are no burn-ups here.
    """
    n_drawn = n_particles
    n_particles = max(n_drawn, n_footprint)
    drawn = np.arange(n_particles) < n_drawn
    # And the intact engines, launch_fragments' last pieces: the few that fly furthest
    drawn[n_particles - min(LAUNCH_ENGINES, n_particles) :] = True
    rng = np.random.default_rng(42)
    summary = scenario.summary
    sorted_wind = sorted(wind_profile, key=lambda w: w.alt_m)
    wind_alts = np.array([w.alt_m for w in sorted_wind], dtype=np.float64)
    base_u = np.array([w.u_ms for w in sorted_wind], dtype=np.float64) * wind_speed_multiplier
    base_v = np.array([w.v_ms for w in sorted_wind], dtype=np.float64) * wind_speed_multiplier
    rot_rad = math.radians(wind_dir_offset_deg)
    cos_r, sin_r = math.cos(-rot_rad), math.sin(-rot_rad)
    wind_u = base_u * cos_r - base_v * sin_r
    wind_v = base_u * sin_r + base_v * cos_r

    # The same fragments as the Monte Carlo: the NASA breakup model for a rocket-body explosion
    chi, mass = launch_fragments(rng, n_particles)
    area_to_mass = 10.0**chi
    mass_class = size_class(mass)
    beta = 1.0 / (FRAGMENT_DRAG_COEFF * area_to_mass)
    kick = sbm.kick_ms(chi, "explosion", rng, LAUNCH_DV_MAX_MS) * (0.85 + 0.25 * uncertainty_scale) / 1.1
    kick_dir = rng.standard_normal((3, n_particles))
    kick_dir /= np.linalg.norm(kick_dir, axis=0)

    hr = math.radians(summary.heading_deg)
    vx = summary.initial_speed_ms * math.sin(hr) + kick_dir[0] * kick
    vy = summary.initial_speed_ms * math.cos(hr) + kick_dir[1] * kick
    vz = summary.initial_vz_ms + kick_dir[2] * kick
    x = rng.normal(0.0, 1100.0 * uncertainty_scale, size=n_particles)
    y = rng.normal(0.0, 1100.0 * uncertainty_scale, size=n_particles)
    z = np.clip(breakup_alt_km * 1000.0 + rng.normal(0.0, 800.0, size=n_particles), 15000.0, 110000.0)

    dt = 6.0
    steps_per_frame = 20  # 20 * 6s = 120s = 2 min
    frames_out: list[DebrisParticleFrame] = []
    events: list[FragmentEvent] = []

    hit_t: list[np.ndarray] = []
    hit_i: list[np.ndarray] = []

    def _snap(t_min: int) -> None:
        air = (z > 20.0) & drawn
        if not np.any(air):
            frames_out.append(DebrisParticleFrame(time_min=t_min, points=[]))
            return
        lons, lats = local_km_to_lonlat(x[air] / 1000.0, y[air] / 1000.0, summary.breakup_lat, summary.breakup_lon)
        spd = np.sqrt(vx[air] ** 2 + vy[air] ** 2 + vz[air] ** 2)
        # As the Monte Carlo's: each fragment's index and mass after its class and speed
        pts = [
            [
                round(float(lo), 4),
                round(float(la), 4),
                round(float(alt), 1),
                int(mc),
                round(float(v), 0),
                int(i),
                round(float(m), 4),
            ]
            for lo, la, alt, mc, v, i, m in zip(
                lons, lats, z[air], mass_class[air], spd, np.flatnonzero(air), mass[air]
            )
        ]
        frames_out.append(DebrisParticleFrame(time_min=t_min, points=pts))

    _snap(0)
    # Step only the fragments still in the air: compact copies of their state, written back
    # for each frame. Landed fragments stay where they touched down, at rest.
    ids = np.flatnonzero(z > 0.0)
    cx, cy, cz = x[ids], y[ids], z[ids]
    cvx, cvy, cvz, cb = vx[ids], vy[ids], vz[ids], beta[ids]
    step = 0
    for frame_idx in range(1, len(TIME_GRID_MIN)):
        for _ in range(steps_per_frame):
            step += 1
            if ids.size == 0:
                break
            rho = atmospheric_density(cz)
            zc = np.clip(cz, wind_alts[0], wind_alts[-1])
            wu = np.interp(zc, wind_alts, wind_u)
            wv = np.interp(zc, wind_alts, wind_v)
            vrx = cvx - wu
            vry = cvy - wv
            vrz = cvz
            spd = np.sqrt(vrx * vrx + vry * vry + vrz * vrz)
            damp = 1.0 / (1.0 + (rho * spd * dt) / (2.0 * cb))
            vx_n = wu + vrx * damp
            vy_n = wv + vry * damp
            vz_n = (vrz - GRAVITY_MS2 * dt) * damp
            cx += 0.5 * (cvx + vx_n) * dt
            cy += 0.5 * (cvy + vy_n) * dt
            zn = cz + 0.5 * (cvz + vz_n) * dt
            landed = zn <= 0.0
            if np.any(landed):
                z_before = cz[landed]
                frac_v = np.clip(z_before / np.maximum(1e-9, z_before - zn[landed]), 0.0, 1.0)
                hit_t.append((step - 1 + frac_v) * dt)
                down = ids[landed]
                hit_i.append(down)
                for j in np.flatnonzero(landed):
                    i = ids[j]
                    if not drawn[i]:
                        continue
                    frac = float(cz[j] / max(1e-9, cz[j] - zn[j]))
                    hlon, hlat = local_km_to_lonlat(
                        cx[j] / 1000.0, cy[j] / 1000.0, summary.breakup_lat, summary.breakup_lon
                    )
                    events.append(
                        FragmentEvent(
                            kind="impact",
                            time_min=round((step - 1 + min(1.0, max(0.0, frac))) * dt / 60.0, 3),
                            lon=round(float(hlon), 4),
                            lat=round(float(hlat), 4),
                            alt_m=0.0,
                            mass_class=int(mass_class[i]),
                            speed_ms=round(float(math.sqrt(vx_n[j] ** 2 + vy_n[j] ** 2 + vz_n[j] ** 2)), 1),
                        )
                    )
                x[down], y[down] = cx[landed], cy[landed]
                z[down] = 0.0
                vx[down] = 0.0
                vy[down] = 0.0
                vz[down] = 0.0
                up = ~landed
                ids, cx, cy, cb = ids[up], cx[up], cy[up], cb[up]
                cvx, cvy, cvz, cz = vx_n[up], vy_n[up], vz_n[up], zn[up]
            else:
                cvx, cvy, cvz, cz = vx_n, vy_n, vz_n, zn
        x[ids], y[ids], z[ids] = cx, cy, cz
        vx[ids], vy[ids], vz[ids] = cvx, cvy, cvz
        _snap(frame_idx * 2)
    hits = np.concatenate(hit_i) if hit_i else np.zeros(0, dtype=np.int64)
    footprint = build_footprint(
        np.concatenate(hit_t) if hit_t else np.zeros(0),
        x[hits],
        y[hits],
        mass_class[hits],
        n_particles,
        summary.breakup_lat,
        summary.breakup_lon,
    )
    return frames_out, events, footprint


class SurrogateEngine:
    def __init__(self, model_path: Path = SURROGATE_MODEL_PATH) -> None:
        self.model_path = model_path
        self.bundle: dict | None = None
        self.mc_baseline_ms: float = 0.0
        self.reload()

    @staticmethod
    def _load_compatible(model_path: Path) -> dict | None:
        """Load the bundle only if it was trained on this code's feature layout."""
        if not model_path.exists():
            return None
        bundle = joblib.load(model_path)
        if bundle.get("feature_names") != FEATURE_NAMES:
            print(
                f"[surrogate] {model_path.name} was trained on a different feature layout; "
                "ignoring it (run scripts/train_surrogate.py). Monte Carlo stays available."
            )
            return None
        return bundle

    def _warm_predict(self) -> None:
        """One full prediction at startup, so the first request is timed warm.

        The Monte Carlo baseline is a median of warm runs; without this the first surrogate
        request also pays one-off setup (~50 ms) and the speedup would compare cold vs warm.
        """
        scenario = SCENARIOS["caribbean_breakup"]
        self.predict(
            scenario=scenario,
            wind_profile=scenario.cached_wind,
            wind_speed_multiplier=1.0,
            wind_dir_offset_deg=0.0,
            breakup_alt_km=scenario.summary.default_breakup_alt_km,
            uncertainty_scale=1.0,
        )

    @staticmethod
    def _measure_mc_baseline_ms(repeats: int = 3) -> float:
        """Median CPU time of the Monte Carlo step on this machine, measured at startup.

        Both engines are timed on the calling thread's CPU clock, so concurrent requests
        (live traffic, satellites) in the same server don't distort the comparison.

        Same work as the app's Monte Carlo engine at default settings: 2,400-fragment
        dispersion plus 4D slice building, on the Caribbean scenario.
        """
        scenario = SCENARIOS["caribbean_breakup"]
        times: list[float] = []
        for _ in range(repeats):
            t0 = time.thread_time()
            phys = run_monte_carlo_dispersion(
                scenario=scenario,
                wind_profile=scenario.cached_wind,
                num_fragments=2400,
            )
            build_4d_hazard_slices(phys)
            times.append((time.thread_time() - t0) * 1000.0)
        return float(np.median(times))

    def _warmup(self) -> None:
        if self.bundle is None:
            return
        dummy = np.zeros((124, len(FEATURE_NAMES)), dtype=np.float64)
        with threadpool_limits(limits=1):
            _ = self.bundle["classifier"].predict_proba(dummy)
            for reg in self.bundle["regressors"].values():
                _ = reg.predict(dummy)
        # Warm polygon builder once so first HTTP call achieves steady-state speed
        _ = ellipse_polygon_lonlat(10.0, 10.0, 20.0, 10.0, 0.3, 18.0, 22.0, -73.0)

    @property
    def is_loaded(self) -> bool:
        return self.bundle is not None

    @property
    def reference_fragments(self) -> int:
        """Fragments in the Monte Carlo runs the model was trained on (its counts are theirs)."""
        if self.bundle is None:
            return 2400
        return int(self.bundle.get("mc_reference_fragments", 2400))

    def out_of_domain(
        self,
        summary: ScenarioSummary,
        wind_profile: list[WindLayer],
        wind_speed_multiplier: float,
        wind_dir_offset_deg: float,
        breakup_alt_km: float,
        uncertainty_scale: float,
    ) -> str | None:
        """None if every input is inside the range the surrogate was trained and calibrated
        on; otherwise which one is outside. Outside it, the measured coverage doesn't apply."""
        if self.bundle is None:
            return "surrogate model not loaded"
        feats = surrogate_base_features(
            summary, wind_profile, wind_speed_multiplier, wind_dir_offset_deg, breakup_alt_km, uncertainty_scale
        )
        lo, hi = self.bundle["feature_min"], self.bundle["feature_max"]
        for name, val, a, b in zip(FEATURE_NAMES[2:], feats, lo, hi):
            tol = 0.02 * max(1.0, abs(b - a))
            if val < a - tol or val > b + tol:
                return f"{name} {val:.1f} is outside the surrogate's training range [{a:.1f}, {b:.1f}]"
        return None

    def get_validation_summary(self) -> dict:
        if self.bundle is None:
            return {
                "is_loaded": False,
                "empirical_coverage_pct": 0.0,
                "target_coverage_pct": 95.0,
                "mc_baseline_ms": 0.0,
                "trained_scenarios": [],
                "band_quantiles_km": [],
                "calibration_curve": [],
            }
        q_by_band: list[float] = self.bundle["conformal_q_by_band"]
        emp = float(self.bundle["empirical_coverage_pct"])
        band_quantiles = [
            {
                "band_id": band.band_id,
                "band_label": band.band_label,
                "conformal_q_km": round(float(q_by_band[idx]), 2),
            }
            for idx, band in enumerate(FL_BANDS)
            if idx < len(q_by_band)
        ]
        # Every point is measured on held-out test runs at training time (train_surrogate.py)
        calibration_curve = list(self.bundle.get("calibration_curve", []))
        return {
            "is_loaded": True,
            "empirical_coverage_pct": round(emp, 1),
            "target_coverage_pct": float(self.bundle.get("conformal_target_pct", 95.0)),
            "mc_baseline_ms": round(self.mc_baseline_ms, 1),
            "n_test_slices": int(self.bundle.get("n_test_active_slices", 0)),
            "trained_scenarios": list(self.bundle.get("trained_scenarios", [])),
            "band_quantiles_km": band_quantiles,
            "calibration_curve": calibration_curve,
        }

    def reload(self) -> bool:
        self.bundle = self._load_compatible(self.model_path)
        if self.bundle is not None:
            self._warmup()
            self.mc_baseline_ms = self._measure_mc_baseline_ms()
            self._warm_predict()
            return True
        return False

    def predict(
        self,
        scenario: ScenarioDefinition,
        wind_profile: list[WindLayer],
        wind_speed_multiplier: float,
        wind_dir_offset_deg: float,
        breakup_alt_km: float,
        uncertainty_scale: float,
        risk_threshold_pc: float = 1e-7,
    ) -> tuple[
        list[HazardSlice],
        list[list[float]],
        float,
        list[DebrisParticleFrame],
        float,
        float,
        float,
        float,
        list[FragmentEvent],
    ]:
        """Run fast ML surrogate inference + split conformal safety envelope."""
        if self.bundle is None:
            raise RuntimeError("ML surrogate bundle not loaded. Run train_surrogate.py first.")

        t0 = time.thread_time()
        X = build_feature_matrix(
            scenario.summary,
            wind_profile,
            wind_speed_multiplier,
            wind_dir_offset_deg,
            breakup_alt_km,
            uncertainty_scale,
        )

        clf = self.bundle["classifier"]
        regs = self.bundle["regressors"]
        conformal_q_by_band: list[float] = self.bundle["conformal_q_by_band"]
        empirical_coverage_pct: float = float(self.bundle["empirical_coverage_pct"])

        with threadpool_limits(limits=1):
            probs = clf.predict_proba(X)[:, 1]
            active_mask = probs >= 0.25

            # Predict ellipse geometry for active rows in one vectorized batch
            cx_all = regs["cx"].predict(X)
            cy_all = regs["cy"].predict(X)
            rx_all = np.maximum(3.0, regs["rx"].predict(X))
            ry_all = np.maximum(2.5, regs["ry"].predict(X))
            cos2_all = regs["cos2t"].predict(X)
            sin2_all = regs["sin2t"].predict(X)
            logf_all = regs["log_frags"].predict(X)

        slices: list[HazardSlice] = []
        margins_used: list[float] = []

        risk_mult = risk_threshold_margin_multiplier(risk_threshold_pc)
        phi = track_frame_angle(scenario.summary.heading_deg)
        cx_all, cy_all = from_track_frame(cx_all, cy_all, phi)
        idx = 0
        for t_min in TIME_GRID_MIN:
            for b_idx, band in enumerate(FL_BANDS):
                if active_mask[idx]:
                    # Calibrated conformal margin, scaled by uncertainty. Tighter risk targets may
                    # widen it, but it never drops below the calibrated value: below that, the
                    # measured coverage would no longer apply.
                    margin_km = (
                        max(BASE_MARGIN_KM, conformal_q_by_band[b_idx])
                        * uncertainty_scale
                        * max(1.0, risk_mult)
                    )
                    margins_used.append(margin_km)
                    angle_rad = 0.5 * math.atan2(float(sin2_all[idx]), float(cos2_all[idx])) + phi
                    ring, area_km2 = ellipse_polygon_lonlat(
                        cx_km=float(cx_all[idx]),
                        cy_km=float(cy_all[idx]),
                        rx_km=float(rx_all[idx]),
                        ry_km=float(ry_all[idx]),
                        angle_rad=angle_rad,
                        margin_km=margin_km,
                        origin_lat=scenario.summary.breakup_lat,
                        origin_lon=scenario.summary.breakup_lon,
                    )
                    frags = max(3, int(round(math.expm1(max(0.0, float(logf_all[idx]))))))
                    inside_pc, edge_pc = slice_pc_per_minute(frags, area_km2, band.lower_m, band.upper_m)

                    slices.append(
                        HazardSlice(
                            time_min=t_min,
                            band_id=band.band_id,
                            band_label=band.band_label,
                            lower_fl=band.lower_fl,
                            upper_fl=band.upper_fl,
                            lower_m=band.lower_m,
                            upper_m=band.upper_m,
                            polygon_lonlat=ring,
                            area_km2=area_km2,
                            active_fragments=frags,
                            peak_risk_pc=inside_pc,
                            boundary_risk_pc=edge_pc,
                            conformal_margin_km=round(margin_km, 2),
                        )
                    )
                idx += 1

        static_poly, static_area_km2 = static_polygon_from_slices(
            slices,
            scenario.summary.breakup_lat,
            scenario.summary.breakup_lon,
            uncertainty_scale,
        )
        particle_frames, fragment_events, footprint = _fast_particle_preview(
            scenario,
            wind_profile,
            wind_speed_multiplier,
            wind_dir_offset_deg,
            breakup_alt_km,
            uncertainty_scale,
        )
        mean_margin = float(np.mean(margins_used)) if margins_used else BASE_MARGIN_KM * uncertainty_scale
        # Whole surrogate step (inference, polygons, static closure, particle preview), the
        # same scope as the Monte Carlo step it replaces (dispersion + slice building).
        # Thread CPU time, like the Monte Carlo timings.
        surrogate_ms = (time.thread_time() - t0) * 1000.0

        return (
            slices,
            static_poly,
            static_area_km2,
            particle_frames,
            round(surrogate_ms, 2),
            round(self.mc_baseline_ms, 1),
            round(empirical_coverage_pct, 1),
            round(mean_margin, 2),
            fragment_events,
            footprint,
        )


surrogate_engine = SurrogateEngine()
