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
from .models import DebrisParticleFrame, HazardSlice, WindLayer
from .physics import (
    GRAVITY_MS2,
    atmospheric_density,
    local_km_to_lonlat,
    run_monte_carlo_dispersion,
)
from .risk import slice_pc_per_minute
from .scenarios import SCENARIOS, ScenarioDefinition


DATA_DIR = Path(__file__).resolve().parent.parent / "data"
SURROGATE_MODEL_PATH = DATA_DIR / "surrogate_model.joblib"

TIME_GRID_MIN = list(range(0, 62, 2))  # 0, 2, ..., 60 (31 steps)


def wind_summary_features(
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
) -> tuple[float, float, float, float]:
    """Extract scaled & rotated low-alt (0-5km) and jet-stream (8-14km) mean (u, v) in m/s."""
    rot_rad = math.radians(wind_dir_offset_deg)
    cos_r = math.cos(-rot_rad)
    sin_r = math.sin(-rot_rad)

    low_uv = [(w.u_ms, w.v_ms) for w in wind_profile if w.alt_m <= 5600.0]
    jet_uv = [(w.u_ms, w.v_ms) for w in wind_profile if 8000.0 <= w.alt_m <= 14000.0]

    if not low_uv:
        low_uv = [(wind_profile[0].u_ms, wind_profile[0].v_ms)]
    if not jet_uv:
        jet_uv = [(wind_profile[len(wind_profile) // 2].u_ms, wind_profile[len(wind_profile) // 2].v_ms)]

    lu = float(np.mean([p[0] for p in low_uv])) * wind_speed_multiplier
    lv = float(np.mean([p[1] for p in low_uv])) * wind_speed_multiplier
    ju = float(np.mean([p[0] for p in jet_uv])) * wind_speed_multiplier
    jv = float(np.mean([p[1] for p in jet_uv])) * wind_speed_multiplier

    low_u = lu * cos_r - lv * sin_r
    low_v = lu * sin_r + lv * cos_r
    jet_u = ju * cos_r - jv * sin_r
    jet_v = ju * sin_r + jv * cos_r
    return low_u, low_v, jet_u, jet_v


def build_feature_matrix(
    scenario_id: str,
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
    breakup_alt_km: float,
    uncertainty_scale: float,
) -> np.ndarray:
    scenario_idx = 0.0 if scenario_id == "caribbean_breakup" else 1.0
    low_u, low_v, jet_u, jet_v = wind_summary_features(
        wind_profile, wind_speed_multiplier, wind_dir_offset_deg
    )

    rows: list[list[float]] = []
    for t_min in TIME_GRID_MIN:
        for b_idx in range(len(FL_BANDS)):
            rows.append(
                [
                    scenario_idx,
                    float(t_min),
                    float(b_idx),
                    float(wind_speed_multiplier),
                    float(wind_dir_offset_deg),
                    float(breakup_alt_km),
                    float(uncertainty_scale),
                    low_u,
                    low_v,
                    jet_u,
                    jet_v,
                ]
            )
    return np.asarray(rows, dtype=np.float64)


def _fast_particle_preview(
    scenario: ScenarioDefinition,
    wind_profile: list[WindLayer],
    wind_speed_multiplier: float,
    wind_dir_offset_deg: float,
    breakup_alt_km: float,
    uncertainty_scale: float,
    n_particles: int = 150,
) -> list[DebrisParticleFrame]:
    """Lightweight 150-particle coarse rollout (~2-3 ms) so 3D debris dots animate smoothly."""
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

    mass_class = rng.choice(4, size=n_particles, p=[0.12, 0.25, 0.33, 0.30]).astype(np.int32)
    beta = np.empty(n_particles, dtype=np.float64)
    dv_sigma = np.empty(n_particles, dtype=np.float64)
    for cls, (b_lo, b_hi, sig) in enumerate(
        [(350.0, 1200.0, 65.0), (35.0, 160.0, 115.0), (4.5, 22.0, 175.0), (0.85, 3.8, 230.0)]
    ):
        mask = mass_class == cls
        beta[mask] = rng.uniform(b_lo, b_hi, size=mask.sum())
        dv_sigma[mask] = sig

    hr = math.radians(summary.heading_deg)
    vx = summary.initial_speed_ms * math.sin(hr) + rng.normal(0.0, dv_sigma)
    vy = summary.initial_speed_ms * math.cos(hr) + rng.normal(0.0, dv_sigma)
    vz = summary.initial_vz_ms + rng.normal(0.0, dv_sigma * 0.65)
    x = rng.normal(0.0, 1100.0 * uncertainty_scale, size=n_particles)
    y = rng.normal(0.0, 1100.0 * uncertainty_scale, size=n_particles)
    z = np.clip(breakup_alt_km * 1000.0 + rng.normal(0.0, 800.0, size=n_particles), 15000.0, 110000.0)

    dt = 6.0
    steps_per_frame = 20  # 20 * 6s = 120s = 2 min
    frames_out: list[DebrisParticleFrame] = []

    def _snap(t_min: int) -> None:
        air = z > 20.0
        if not np.any(air):
            frames_out.append(DebrisParticleFrame(time_min=t_min, points=[]))
            return
        lons, lats = local_km_to_lonlat(x[air] / 1000.0, y[air] / 1000.0, summary.breakup_lat, summary.breakup_lon)
        pts = [
            [round(float(lo), 4), round(float(la), 4), round(float(alt), 1), int(mc)]
            for lo, la, alt, mc in zip(lons, lats, z[air], mass_class[air])
        ]
        frames_out.append(DebrisParticleFrame(time_min=t_min, points=pts))

    _snap(0)
    for frame_idx in range(1, len(TIME_GRID_MIN)):
        for _ in range(steps_per_frame):
            air = z > 0.0
            if not np.any(air):
                break
            za = z[air]
            rho = atmospheric_density(za)
            zc = np.clip(za, wind_alts[0], wind_alts[-1])
            wu = np.interp(zc, wind_alts, wind_u)
            wv = np.interp(zc, wind_alts, wind_v)
            vrx = vx[air] - wu
            vry = vy[air] - wv
            vrz = vz[air]
            spd = np.sqrt(vrx * vrx + vry * vry + vrz * vrz)
            damp = 1.0 / (1.0 + (rho * spd * dt) / (2.0 * beta[air]))
            vx_n = wu + vrx * damp
            vy_n = wv + vry * damp
            vz_n = (vrz - GRAVITY_MS2 * dt) * damp
            x[air] += 0.5 * (vx[air] + vx_n) * dt
            y[air] += 0.5 * (vy[air] + vy_n) * dt
            zn = za + 0.5 * (vz[air] + vz_n) * dt
            landed = zn <= 0.0
            if np.any(landed):
                zn[landed] = 0.0
                vx_n[landed] = 0.0
                vy_n[landed] = 0.0
                vz_n[landed] = 0.0
            vx[air], vy[air], vz[air], z[air] = vx_n, vy_n, vz_n, zn
        _snap(frame_idx * 2)
    return frames_out


class SurrogateEngine:
    def __init__(self, model_path: Path = SURROGATE_MODEL_PATH) -> None:
        self.model_path = model_path
        self.bundle: dict | None = None
        self.mc_baseline_ms: float = 0.0
        if model_path.exists():
            self.bundle = joblib.load(model_path)
            self._warmup()
            self.mc_baseline_ms = self._measure_mc_baseline_ms()
            self._warm_predict()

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
        dummy = np.zeros((124, 11), dtype=np.float64)
        with threadpool_limits(limits=1):
            _ = self.bundle["classifier"].predict_proba(dummy)
            for reg in self.bundle["regressors"].values():
                _ = reg.predict(dummy)
        # Warm polygon builder once so first HTTP call achieves steady-state speed
        _ = ellipse_polygon_lonlat(10.0, 10.0, 20.0, 10.0, 0.3, 18.0, 22.0, -73.0)

    @property
    def is_loaded(self) -> bool:
        return self.bundle is not None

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
            "trained_scenarios": ["caribbean_breakup", "iberian_reentry"],
            "band_quantiles_km": band_quantiles,
            "calibration_curve": calibration_curve,
        }

    def reload(self) -> bool:
        if self.model_path.exists():
            self.bundle = joblib.load(self.model_path)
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
    ]:
        """Run fast ML surrogate inference + split conformal safety envelope."""
        if self.bundle is None:
            raise RuntimeError("ML surrogate bundle not loaded. Run train_surrogate.py first.")

        t0 = time.thread_time()
        X = build_feature_matrix(
            scenario.summary.scenario_id,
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
                    angle_rad = 0.5 * math.atan2(float(sin2_all[idx]), float(cos2_all[idx]))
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
        particle_frames = _fast_particle_preview(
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
        )


surrogate_engine = SurrogateEngine()
