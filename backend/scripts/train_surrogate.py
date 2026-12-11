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


# Train against the same Monte Carlo the app runs (2400 fragments), so the surrogate's
# coverage is measured relative to the reference it is compared with in the UI.
MC_REFERENCE_FRAGMENTS = 2400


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

    runs_per_scenario = 140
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
                num_fragments=MC_REFERENCE_FRAGMENTS,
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

    # Group split by run (no leakage between splits):
    #   70% train the models, 15% calibrate the conformal margins,
    #   15% held-out test runs that are only used to *measure* coverage.
    all_runs = np.arange(run_counter)
    rng.shuffle(all_runs)
    n_train = int(0.70 * run_counter)
    n_cal = int(0.15 * run_counter)
    train_runs = set(all_runs[:n_train].tolist())
    cal_runs = set(all_runs[n_train : n_train + n_cal].tolist())

    train_mask = np.array([r in train_runs for r in run_arr], dtype=bool)
    cal_mask = np.array([r in cal_runs for r in run_arr], dtype=bool)
    test_mask = ~(train_mask | cal_mask)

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

    def _score_rows(mask: np.ndarray) -> list[tuple[int, bool, float]]:
        """For every truly-active row: (band, detected?, margin needed / uncertainty_scale)."""
        idx = np.where(mask & (y_act == 1))[0]
        Xs = X[idx]
        probs = clf.predict_proba(Xs)[:, 1]
        p_cx = regs["cx"].predict(Xs)
        p_cy = regs["cy"].predict(Xs)
        p_rx = np.maximum(3.0, regs["rx"].predict(Xs))
        p_ry = np.maximum(2.5, regs["ry"].predict(Xs))
        p_c2 = regs["cos2t"].predict(Xs)
        p_s2 = regs["sin2t"].predict(Xs)
        rows: list[tuple[int, bool, float]] = []
        for k, gi in enumerate(idx):
            pts_km, true_buf = cal_geoms[int(gi)]
            u_scale = float(X[gi, 6])
            ang = 0.5 * math.atan2(float(p_s2[k]), float(p_c2[k]))
            m_req = _min_margin_for_containment(
                pts_km, true_buf,
                float(p_cx[k]), float(p_cy[k]), float(p_rx[k]), float(p_ry[k]), ang,
            )
            # Runtime margin is max(BASE, q) * uncertainty_scale, so score in those units
            rows.append((int(X[gi, 2]), bool(probs[k] >= 0.25), m_req / max(0.8, u_scale)))
        return rows

    print("Scoring calibration and held-out test runs...")
    t_inf0 = time.perf_counter()
    cal_rows = _score_rows(cal_mask)
    test_rows = _score_rows(test_mask)
    cal_inf_ms = ((time.perf_counter() - t_inf0) * 1000.0) / max(1, run_counter - n_train)

    def _conformal_q(alpha: float) -> list[float]:
        """Split-conformal quantile per band: the ceil((n+1)(1-alpha))-th smallest score.

        Missed detections count as an infinite score, so the margin also has to cover
        the classifier's misses where it can (and coverage below reports them honestly).
        """
        qs: list[float] = []
        for b_idx in range(len(FL_BANDS)):
            scores = sorted(s if det else math.inf for b, det, s in cal_rows if b == b_idx)
            if not scores:
                qs.append(BASE_MARGIN_KM + 4.0)
                continue
            k = math.ceil((len(scores) + 1) * (1.0 - alpha))
            q = scores[min(k, len(scores)) - 1]
            if not math.isfinite(q):  # too many misses to cover at this level: largest finite score
                finite = [s for s in scores if math.isfinite(s)]
                q = finite[-1] if finite else BASE_MARGIN_KM + 4.0
            qs.append(max(BASE_MARGIN_KM + 2.0, float(q)))
        return qs

    def _test_coverage(q_by_band: list[float]) -> float:
        """Fraction of truly-active held-out slices that are detected AND contained."""
        hits = sum(
            1 for b, det, s in test_rows if det and s <= max(BASE_MARGIN_KM, q_by_band[b])
        )
        return 100.0 * hits / max(1, len(test_rows))

    print("Calibrating split conformal margins and measuring held-out coverage...")
    TARGET = 0.95
    conformal_q_by_band = [round(q, 2) for q in _conformal_q(1.0 - TARGET)]
    empirical_coverage_pct = round(_test_coverage(conformal_q_by_band), 1)
    calibration_curve = [
        {"nominal_pct": round(100.0 * lvl, 1), "empirical_pct": round(_test_coverage(_conformal_q(1.0 - lvl)), 1)}
        for lvl in (0.80, 0.85, 0.90, 0.95, 0.99)
    ]

    # Training-machine reference only; the app re-measures Monte Carlo on its own machine
    t_mc = time.perf_counter()
    _ = run_monte_carlo_dispersion(
        SCENARIOS["caribbean_breakup"],
        SCENARIOS["caribbean_breakup"].cached_wind,
        num_fragments=MC_REFERENCE_FRAGMENTS,
    )
    mc_baseline_ms_training = round((time.perf_counter() - t_mc) * 1000.0, 1)

    bundle = {
        "classifier": clf,
        "regressors": regs,
        "conformal_target_pct": round(100.0 * TARGET, 1),
        "conformal_q_by_band": conformal_q_by_band,
        "empirical_coverage_pct": empirical_coverage_pct,
        "calibration_curve": calibration_curve,
        "mc_reference_fragments": MC_REFERENCE_FRAGMENTS,
        "mc_baseline_ms_training": mc_baseline_ms_training,
        "cal_inference_ms": round(cal_inf_ms, 2),
        "n_train_runs": n_train,
        "n_cal_runs": n_cal,
        "n_test_runs": run_counter - n_train - n_cal,
        "n_test_active_slices": len(test_rows),
    }
    joblib.dump(bundle, SURROGATE_MODEL_PATH, compress=3)

    det_rate = 100.0 * sum(1 for _, det, _ in test_rows if det) / max(1, len(test_rows))
    print(f"Saved surrogate model -> {SURROGATE_MODEL_PATH}")
    print(f"Conformal margins (km @ 1.0x uncertainty, {TARGET:.0%} target) by FL band: {conformal_q_by_band}")
    print(f"Held-out test: {len(test_rows)} active slices | detection {det_rate:.1f}% | coverage {empirical_coverage_pct:.1f}%")
    print("Calibration curve (nominal -> empirical on test runs):")
    for pt in calibration_curve:
        print(f"  {pt['nominal_pct']:5.1f}% -> {pt['empirical_pct']:5.1f}%")
    print(f"MC reference ({MC_REFERENCE_FRAGMENTS} fragments) on this machine: {mc_baseline_ms_training:.1f} ms")

if __name__ == "__main__":
    main()
