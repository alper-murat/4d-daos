from __future__ import annotations

import math
import sys
import time
from pathlib import Path

# Allow running directly via `backend/.venv/bin/python backend/scripts/train_surrogate.py`
ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import joblib
import numpy as np
from shapely.geometry import MultiPoint
from sklearn.ensemble import HistGradientBoostingClassifier, HistGradientBoostingRegressor

from app.airspace import BASE_MARGIN_KM, FL_BANDS, VERTICAL_WINDOW_PAD_M
from app.ml_surrogate import DATA_DIR, SURROGATE_MODEL_PATH, TIME_GRID_MIN, wind_summary_features
from app.physics import run_monte_carlo_dispersion
from app.scenarios import SCENARIOS


def _extract_ellipse_target(pts_km: np.ndarray) -> tuple[float, float, float, float, float, float]:
    cx, cy = np.mean(pts_km, axis=0)
    centered = pts_km - np.array([cx, cy])
    if len(pts_km) >= 3:
        cov = np.cov(centered, rowvar=False)
        eigvals, eigvecs = np.linalg.eigh(cov)
        order = np.argsort(eigvals)[::-1]
        v1 = eigvecs[:, order[0]]
        v2 = eigvecs[:, order[1]]
        proj1 = np.abs(centered @ v1)
        proj2 = np.abs(centered @ v2)
        rx = float(np.max(proj1))
        ry = float(np.max(proj2))
        theta = math.atan2(float(v1[1]), float(v1[0]))
    else:
        rx, ry, theta = 5.0, 5.0, 0.0
    return (
        float(cx),
        float(cy),
        max(2.0, rx),
        max(2.0, ry),
        math.cos(2.0 * theta),
        math.sin(2.0 * theta),
    )


def _min_margin_for_containment(
    true_pts_km: np.ndarray,
    true_buffer_km: float,
    pred_cx: float,
    pred_cy: float,
    pred_rx: float,
    pred_ry: float,
    pred_angle: float,
) -> float:
    """Minimum additive margin m (km) so ellipse(rx+m, ry+m) encloses true buffered hull."""
    poly = MultiPoint(true_pts_km).convex_hull.buffer(true_buffer_km, quad_segs=5)
    verts = np.asarray(poly.exterior.coords, dtype=np.float64)
    dx = verts[:, 0] - pred_cx
    dy = verts[:, 1] - pred_cy
    ca = math.cos(pred_angle)
    sa = math.sin(pred_angle)
    p1 = dx * ca + dy * sa
    p2 = -dx * sa + dy * ca

    lo, hi = 0.0, 140.0
    for _ in range(16):
        mid = 0.5 * (lo + hi)
        a = max(4.0, pred_rx) + mid
        b = max(4.0, pred_ry) + mid
        inside = np.all((p1 / a) ** 2 + (p2 / b) ** 2 <= 1.0)
        if inside:
            hi = mid
        else:
            lo = mid
    return hi


def main() -> None:
    rng = np.random.default_rng(2026)
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    runs_per_scenario = 120
    scenario_ids = ["caribbean_breakup", "iberian_reentry"]

    X_rows: list[list[float]] = []
    y_active: list[int] = []
    y_cx: list[float] = []
    y_cy: list[float] = []
    y_rx: list[float] = []
    y_ry: list[float] = []
    y_cos2: list[float] = []
    y_sin2: list[float] = []
    y_logf: list[float] = []
    run_ids: list[int] = []

    # Calibration geometries stored per row for exact conformal scoring
    cal_geoms: dict[int, tuple[np.ndarray, float]] = {}

    mc_times_ms: list[float] = []
    run_counter = 0

    print(f"Generating {runs_per_scenario * len(scenario_ids)} Monte Carlo training/calibration runs...")
    for s_idx, scenario_id in enumerate(scenario_ids):
        scenario = SCENARIOS[scenario_id]
        for _ in range(runs_per_scenario):
            w_mult = float(rng.uniform(0.4, 2.2))
            w_dir = float(rng.uniform(-60.0, 60.0))
            alt_km = float(rng.uniform(45.0, 90.0))
            u_scale = float(rng.uniform(0.8, 2.5))

            t_start = time.perf_counter()
            phys = run_monte_carlo_dispersion(
                scenario=scenario,
                wind_profile=scenario.cached_wind,
                wind_speed_multiplier=w_mult,
                wind_dir_offset_deg=w_dir,
                breakup_alt_km=alt_km,
                uncertainty_scale=u_scale,
                num_fragments=1100,
                seed_override=int(rng.integers(1, 2**30)),
            )
            mc_times_ms.append((time.perf_counter() - t_start) * 1000.0)

            low_u, low_v, jet_u, jet_v = wind_summary_features(scenario.cached_wind, w_mult, w_dir)

            for frame in phys.frames:
                for b_idx, band in enumerate(FL_BANDS):
                    row_idx = len(X_rows)
                    X_rows.append(
                        [
                            float(s_idx),
                            float(frame.time_min),
                            float(b_idx),
                            w_mult,
                            w_dir,
                            alt_km,
                            u_scale,
                            low_u,
                            low_v,
                            jet_u,
                            jet_v,
                        ]
                    )
                    run_ids.append(run_counter)

                    mask = (
                        frame.hazardous
                        & (frame.alt_m >= max(1.0, band.lower_m - VERTICAL_WINDOW_PAD_M))
                        & (frame.alt_m <= band.upper_m + VERTICAL_WINDOW_PAD_M)
                    )
                    cnt = int(np.sum(mask))
                    if cnt >= 3:
                        pts_km = np.column_stack([frame.x_km[mask], frame.y_km[mask]])
                        cx, cy, rx, ry, c2, s2 = _extract_ellipse_target(pts_km)
                        y_active.append(1)
                        y_cx.append(cx)
                        y_cy.append(cy)
                        y_rx.append(rx)
                        y_ry.append(ry)
                        y_cos2.append(c2)
                        y_sin2.append(s2)
                        y_logf.append(math.log1p(cnt))
                        cal_geoms[row_idx] = (pts_km, BASE_MARGIN_KM * u_scale)
                    else:
                        y_active.append(0)
                        y_cx.append(0.0)
                        y_cy.append(0.0)
                        y_rx.append(0.0)
                        y_ry.append(0.0)
                        y_cos2.append(1.0)
                        y_sin2.append(0.0)
                        y_logf.append(0.0)

            run_counter += 1

    X = np.asarray(X_rows, dtype=np.float64)
    y_act = np.asarray(y_active, dtype=np.int32)
    run_arr = np.asarray(run_ids, dtype=np.int32)

    # Group split: 80% train runs, 20% held-out calibration runs
    all_runs = np.arange(run_counter)
    rng.shuffle(all_runs)
    split_idx = int(0.8 * run_counter)
    train_runs = set(all_runs[:split_idx].tolist())

    train_mask = np.array([r in train_runs for r in run_arr], dtype=bool)
    cal_mask = ~train_mask

    print("Training HistGradientBoostingClassifier & Regressors...")
    clf = HistGradientBoostingClassifier(
        max_iter=130, max_depth=6, learning_rate=0.08, min_samples_leaf=15, random_state=42
    )
    clf.fit(X[train_mask], y_act[train_mask])

    pos_train = train_mask & (y_act == 1)
    targets = {
        "cx": np.asarray(y_cx, dtype=np.float64),
        "cy": np.asarray(y_cy, dtype=np.float64),
        "rx": np.asarray(y_rx, dtype=np.float64),
        "ry": np.asarray(y_ry, dtype=np.float64),
        "cos2t": np.asarray(y_cos2, dtype=np.float64),
        "sin2t": np.asarray(y_sin2, dtype=np.float64),
        "log_frags": np.asarray(y_logf, dtype=np.float64),
    }

    regs: dict[str, HistGradientBoostingRegressor] = {}
    for name, arr in targets.items():
        reg = HistGradientBoostingRegressor(
            max_iter=140, max_depth=6, learning_rate=0.08, min_samples_leaf=12, random_state=42
        )
        reg.fit(X[pos_train], arr[pos_train])
        regs[name] = reg

    # Split Conformal Calibration on held-out calibration runs
    print("Calibrating split conformal safety margins on held-out runs...")
    cal_indices = np.where(cal_mask)[0]
    X_cal = X[cal_indices]

    t_inf0 = time.perf_counter()
    cal_probs = clf.predict_proba(X_cal)[:, 1]
    p_cx = regs["cx"].predict(X_cal)
    p_cy = regs["cy"].predict(X_cal)
    p_rx = np.maximum(3.0, regs["rx"].predict(X_cal))
    p_ry = np.maximum(2.5, regs["ry"].predict(X_cal))
    p_c2 = regs["cos2t"].predict(X_cal)
    p_s2 = regs["sin2t"].predict(X_cal)
    cal_inf_ms = ((time.perf_counter() - t_inf0) * 1000.0) / max(1, (run_counter - split_idx))

    normalized_margins_by_band: list[list[float]] = [[] for _ in FL_BANDS]
    active_recall_hits = 0
    active_recall_total = 0

    for local_i, global_i in enumerate(cal_indices):
        if y_act[global_i] != 1:
            continue
        active_recall_total += 1
        if cal_probs[local_i] >= 0.25:
            active_recall_hits += 1
        pts_km, true_buf = cal_geoms[int(global_i)]
        u_scale = float(X[global_i, 6])
        b_idx = int(X[global_i, 2])
        ang = 0.5 * math.atan2(float(p_s2[local_i]), float(p_c2[local_i]))
        m_req = _min_margin_for_containment(
            pts_km,
            true_buf,
            float(p_cx[local_i]),
            float(p_cy[local_i]),
            float(p_rx[local_i]),
            float(p_ry[local_i]),
            ang,
        )
        normalized_margins_by_band[b_idx].append(m_req / max(0.8, u_scale))

    conformal_q_by_band: list[float] = []
    covered = 0
    total_cal_active = 0
    for b_idx in range(len(FL_BANDS)):
        vals = normalized_margins_by_band[b_idx]
        if vals:
            q = float(np.quantile(vals, 0.96))
            q = max(BASE_MARGIN_KM + 2.0, min(56.0, q))
            conformal_q_by_band.append(round(q, 2))
            for v in vals:
                total_cal_active += 1
                if v <= q:
                    covered += 1
        else:
            conformal_q_by_band.append(round(BASE_MARGIN_KM + 4.0, 2))

    # Combined empirical coverage (detector recall * geometric containment)
    geom_cov = covered / max(1, total_cal_active)
    det_cov = active_recall_hits / max(1, active_recall_total)
    empirical_coverage_pct = round(100.0 * geom_cov * det_cov, 1)

    # Measure full 2400-fragment MC baseline runtime
    t_mc = time.perf_counter()
    _ = run_monte_carlo_dispersion(
        SCENARIOS["caribbean_breakup"],
        SCENARIOS["caribbean_breakup"].cached_wind,
        num_fragments=2400,
    )
    mc_baseline_ms = round((time.perf_counter() - t_mc) * 1000.0, 1)

    bundle = {
        "classifier": clf,
        "regressors": regs,
        "conformal_q_by_band": conformal_q_by_band,
        "empirical_coverage_pct": empirical_coverage_pct,
        "mc_baseline_ms": mc_baseline_ms,
        "cal_inference_ms": round(cal_inf_ms, 2),
        "n_train_runs": split_idx,
        "n_cal_runs": run_counter - split_idx,
    }
    joblib.dump(bundle, SURROGATE_MODEL_PATH, compress=3)

    print(f"Saved surrogate model -> {SURROGATE_MODEL_PATH}")
    print(f"Conformal margins (km @ 1.0x uncertainty) by FL band: {conformal_q_by_band}")
    print(f"Calibration slice recall: {det_cov*100:.1f}% | Geometric coverage: {geom_cov*100:.1f}% | Combined: {empirical_coverage_pct:.1f}%")
    print(f"Mean inference time: {cal_inf_ms:.2f} ms vs 2400-frag MC baseline: {mc_baseline_ms:.1f} ms")


if __name__ == "__main__":
    main()
