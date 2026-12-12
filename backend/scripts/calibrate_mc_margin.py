"""Calibrate the Monte Carlo engine's hazard margin against independent runs.

A Monte Carlo plan is itself one random sample of the debris: run it again with another
seed and every volume's edge moves. The margin around the plan's volumes has to cover
that, just as the surrogate's conformal margin covers its prediction error.

For pairs of runs under identical conditions (seeds A and B), and every (2-minute slot,
FL band) that is active in run B, the score is the margin run A's swept hull needs to
contain run B's reference footprint (its hull plus BASE_MARGIN_KM, the same footprint the
surrogate is calibrated against), divided by the uncertainty scale. A slot active in B but
not in A scores infinity. Split conformal over half the pairs gives the margin per band;
the other half measures coverage.

Launch breakups near 2 km/s. A suborbital breakup (airspace.margin_regime: an upper stage
near the end of its burn, ~6 km/s) keeps these margins, and its coverage is measured instead,
per replay, on REPLAY_PAIRS pairs at the replay's default settings: the share of a fresh run's
slots the plan's volumes contain, and the share of its debris positions inside them. Its
surviving fragments are sparse enough that a fresh run has slots holding a stray fragment or
two where the plan's run has none, so the share stays short of 95% at any margin.

For a reentry the same calibration gives ~750 km per band: window-
spread debris in controlled airspace is too sparse for per-slot volumes to be reproducible
(the 95th-percentile edge shift is still ~340 km at 9,600 fragments), so reentries close
stretches of the static footprint by band and time instead
(airspace.track_segment_closures). Set
CALIBRATE_REENTRY = True to reproduce that number.

Run: backend/.venv/bin/python backend/scripts/calibrate_mc_margin.py  (~3 min)
"""
from __future__ import annotations

import json
import math
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import numpy as np
import shapely
from shapely.geometry import MultiPoint

from app.airspace import BASE_MARGIN_KM, FL_BANDS, MC_MARGIN_PATH, margin_regime, swept_slot_points
from app.physics import run_monte_carlo_dispersion
from app.scenarios import SCENARIOS, ScenarioDefinition, reentry_half_width_min

TARGET = 0.95
CALIBRATE_REENTRY = False
PAIRS = {"launch_anomaly": 120, **({"reentry": 60} if CALIBRATE_REENTRY else {})}
LAUNCH_SCENARIOS = ["caribbean_breakup", "cape_canaveral_abort"]
FRAGMENTS = 2400
REPLAY_PAIRS = 40


def _scores(run_a, run_b, u_scale: float) -> list[tuple[int, float]]:
    """(band index, margin / uncertainty scale) for every slot active in run B."""
    a = swept_slot_points(run_a)
    b = swept_slot_points(run_b)
    out: list[tuple[int, float]] = []
    for key, slot_b in b.items():
        slot_a = a.get(key)
        if slot_a is None:
            out.append((key[1], math.inf))
            continue
        hull_a = MultiPoint(slot_a.points_km).convex_hull
        hull_b = MultiPoint(slot_b.points_km).convex_hull
        if hull_b.geom_type == "Polygon":
            verts = np.asarray(hull_b.exterior.coords)
        else:
            verts = np.asarray(hull_b.coords)
        d_out = float(shapely.distance(hull_a, shapely.points(verts)).max())
        out.append((key[1], (BASE_MARGIN_KM * u_scale + d_out) / u_scale))
    return out


def _positions_inside(run_a, run_b, q_by_band: list[float]) -> tuple[int, int]:
    """(debris positions of run B inside run A's volumes, all of B's positions in a slot)."""
    a = swept_slot_points(run_a)
    inside = total = 0
    for key, slot_b in swept_slot_points(run_b).items():
        total += len(slot_b.points_km)
        slot_a = a.get(key)
        if slot_a is None:
            continue
        vol = MultiPoint(slot_a.points_km).convex_hull.buffer(q_by_band[key[1]])
        inside += int(np.count_nonzero(shapely.contains_xy(vol, slot_b.points_km[:, 0], slot_b.points_km[:, 1])))
    return inside, total


def _measure_replays(q_by_band: list[float]) -> dict[str, dict]:
    """Coverage of the launch margins on each suborbital replay, run as the app runs it."""
    rng = np.random.default_rng(11)
    out: dict[str, dict] = {}
    for sid, scenario in SCENARIOS.items():
        if margin_regime(scenario.summary) != "launch_suborbital":
            continue
        t0 = time.perf_counter()
        scores: list[tuple[int, float]] = []
        inside = total = 0
        for _ in range(REPLAY_PAIRS):
            runs = [
                run_monte_carlo_dispersion(
                    scenario=scenario,
                    wind_profile=scenario.cached_wind,
                    breakup_alt_km=scenario.summary.default_breakup_alt_km,
                    num_fragments=FRAGMENTS,
                    seed_override=int(rng.integers(1, 2**30)),
                )
                for _ in range(2)
            ]
            scores += _scores(runs[0], runs[1], 1.0) + _scores(runs[1], runs[0], 1.0)
            for a, b in ((0, 1), (1, 0)):
                i, n = _positions_inside(runs[a], runs[b], q_by_band)
                inside, total = inside + i, total + n
        missing = 100.0 * float(np.mean([not math.isfinite(sc) for _, sc in scores]))
        covered = 100.0 * float(np.mean([sc <= q_by_band[band] for band, sc in scores]))
        out[sid] = {
            "slot_coverage_pct": round(covered, 1),
            "slots_without_volume_pct": round(missing, 1),
            "debris_inside_pct": round(100.0 * inside / max(1, total), 1),
            "n_slices": len(scores),
            "pairs": REPLAY_PAIRS,
        }
        print(
            f"{sid}: launch margins cover {covered:.1f}% of slots ({missing:.1f}% have no volume in "
            f"the other run) and {out[sid]['debris_inside_pct']}% of debris positions | "
            f"{len(scores)} slices | {time.perf_counter() - t0:.0f} s"
        )
    return out


def _conformal_q(scores: list[float], alpha: float) -> float:
    s = np.sort(np.asarray(scores))
    k = int(math.ceil((len(s) + 1) * (1.0 - alpha))) - 1
    return float(s[min(k, len(s) - 1)])


def main() -> None:
    rng = np.random.default_rng(7)
    result: dict[str, dict] = {}
    for event_type, n_pairs in PAIRS.items():
        t0 = time.perf_counter()
        per_pair: list[list[tuple[int, float]]] = []
        for _ in range(n_pairs):
            if event_type == "reentry":
                scenario: ScenarioDefinition = SCENARIOS["iberian_reentry"]
                lead = float(rng.choice([0.0, 5.0, 15.0, 30.0]))
                window = reentry_half_width_min(lead)
                alt_km = float(rng.uniform(72.0, 85.0))
            else:
                base = SCENARIOS[LAUNCH_SCENARIOS[int(rng.integers(len(LAUNCH_SCENARIOS)))]]
                summary = base.summary.model_copy(
                    update={"heading_deg": float(rng.uniform(0.0, 360.0))}
                )
                scenario = ScenarioDefinition(summary=summary, cached_wind=base.cached_wind, flights=[])
                window = 0.0
                alt_km = float(rng.uniform(55.0, 80.0))
            w_mult = float(rng.uniform(0.5, 1.8))
            w_dir = float(rng.uniform(-45.0, 45.0))
            u_scale = float(rng.uniform(0.8, 2.0))
            runs = [
                run_monte_carlo_dispersion(
                    scenario=scenario,
                    wind_profile=scenario.cached_wind,
                    wind_speed_multiplier=w_mult,
                    wind_dir_offset_deg=w_dir,
                    breakup_alt_km=alt_km,
                    uncertainty_scale=u_scale,
                    num_fragments=FRAGMENTS,
                    seed_override=int(rng.integers(1, 2**30)),
                    release_window_min=window,
                )
                for _ in range(2)
            ]
            # Both directions: each run is the plan once and the fresh sample once
            per_pair.append(_scores(runs[0], runs[1], u_scale) + _scores(runs[1], runs[0], u_scale))

        cal = per_pair[: n_pairs // 2]
        test = per_pair[n_pairs // 2 :]
        q_by_band: list[float] = []
        cov_by_band: list[float] = []
        for b in range(len(FL_BANDS)):
            cal_b = [s for pair in cal for band, s in pair if band == b]
            test_b = [s for pair in test for band, s in pair if band == b]
            q = _conformal_q(cal_b, 1.0 - TARGET) if cal_b else BASE_MARGIN_KM
            if not math.isfinite(q):
                raise SystemExit(f"{event_type} band {b}: more than {1 - TARGET:.0%} of slots missed")
            q = max(BASE_MARGIN_KM, q)
            q_by_band.append(round(q, 2))
            cov_by_band.append(100.0 * float(np.mean(np.asarray(test_b) <= q)) if test_b else 100.0)
        test_all = [(band, s) for pair in test for band, s in pair]
        coverage = 100.0 * float(np.mean([s <= q_by_band[band] for band, s in test_all]))
        result[event_type] = {
            "q_by_band": q_by_band,
            "test_coverage_pct": round(coverage, 1),
            "test_coverage_by_band_pct": [round(c, 1) for c in cov_by_band],
            "n_test_slices": len(test_all),
            "pairs": n_pairs,
        }
        print(
            f"{event_type}: margins {q_by_band} km @1.0x | held-out coverage {coverage:.1f}% "
            f"({len(test_all)} slices) by band {[round(c, 1) for c in cov_by_band]} | "
            f"{time.perf_counter() - t0:.0f} s"
        )

    replays = _measure_replays(result["launch_anomaly"]["q_by_band"])
    MC_MARGIN_PATH.write_text(
        json.dumps(
            {"target_pct": round(100 * TARGET, 1), "fragments": FRAGMENTS, **result, "suborbital_replays": replays},
            indent=2,
        )
        + "\n"
    )
    print(f"Saved -> {MC_MARGIN_PATH}")


if __name__ == "__main__":
    main()
