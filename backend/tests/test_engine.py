from __future__ import annotations

import sys
from pathlib import Path
import numpy as np
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.airspace import build_4d_hazard_slices, compute_band_reopen_schedule
from app.main import app
from app.ml_surrogate import surrogate_engine
from app.physics import run_monte_carlo_dispersion
from app.scenarios import SCENARIOS


client = TestClient(app)


def test_physics_finite_and_top_down_reopening() -> None:
    for scenario_id, scenario in SCENARIOS.items():
        phys = run_monte_carlo_dispersion(
            scenario=scenario,
            wind_profile=scenario.cached_wind,
            wind_speed_multiplier=1.0,
            wind_dir_offset_deg=0.0,
            breakup_alt_km=scenario.summary.default_breakup_alt_km,
            uncertainty_scale=1.0,
            num_fragments=1800,
        )
        assert len(phys.frames) == 31
        for frame in phys.frames:
            assert np.all(np.isfinite(frame.lon))
            assert np.all(np.isfinite(frame.lat))
            assert np.all(np.isfinite(frame.alt_m))

        slices, static_poly, static_area = build_4d_hazard_slices(phys, uncertainty_scale=1.0)
        assert len(slices) > 8, f"{scenario_id} produced too few 4D slices"
        assert len(static_poly) >= 4
        assert static_area > 5000.0

        schedule = compute_band_reopen_schedule(slices)
        by_id = {b.band_id: b for b in schedule}
        # Upper cruising corridor must reopen strictly earlier than surface layer
        assert by_id["FL360_450"].reopen_min < by_id["SFC_180"].reopen_min, (
            f"{scenario_id} reopen schedule did not cascade top-down: {schedule}"
        )


def test_surrogate_loaded_and_fast() -> None:
    assert surrogate_engine.is_loaded, "Surrogate model bundle must be trained and loaded"
    # Warm-cache steady-state inference check
    _ = client.post(
        "/api/simulate",
        json={"scenario_id": "caribbean_breakup", "engine": "surrogate"},
    )
    resp = client.post(
        "/api/simulate",
        json={"scenario_id": "caribbean_breakup", "engine": "surrogate"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["engine_metrics"]["engine_used"] == "surrogate"
    assert data["engine_metrics"]["speedup_factor"] > 10.0
    assert data["engine_metrics"]["conformal_coverage_pct"] >= 94.0


def test_both_scenarios_and_economics_guarantees() -> None:
    for scenario_id in ("caribbean_breakup", "iberian_reentry"):
        for engine in ("surrogate", "monte_carlo"):
            resp = client.post(
                "/api/simulate",
                json={
                    "scenario_id": scenario_id,
                    "engine": engine,
                    "breakup_alt_km": 68.0 if scenario_id == "caribbean_breakup" else 72.0,
                },
            )
            assert resp.status_code == 200
            data = resp.json()
            econ = data["economics"]
            assert econ["total_flights"] >= 50
            assert econ["static_blocked_flights"] >= 15
            assert econ["flights_kept_operational"] >= 10
            assert econ["volume_hours_saved_pct"] >= 50.0
            assert econ["delay_minutes_saved"] > 0.0
            assert econ["fuel_saved_kg"] > 0.0
            assert econ["co2_saved_kg"] > 0.0
            assert econ["max_aircraft_risk_pc"] < 1e-7


def test_uncertainty_monotonic_safety_expansion() -> None:
    low = client.post(
        "/api/simulate",
        json={"scenario_id": "caribbean_breakup", "engine": "surrogate", "uncertainty_scale": 0.9},
    ).json()
    high = client.post(
        "/api/simulate",
        json={"scenario_id": "caribbean_breakup", "engine": "surrogate", "uncertainty_scale": 2.0},
    ).json()
    assert high["economics"]["volume_hours_daos"] > low["economics"]["volume_hours_daos"]
    assert high["engine_metrics"]["conformal_margin_km"] > low["engine_metrics"]["conformal_margin_km"]


def test_notam_and_scenarios_endpoints() -> None:
    scens = client.get("/api/scenarios")
    assert scens.status_code == 200
    assert len(scens.json()) >= 3

    notam = client.post(
        "/api/notam",
        json={"scenario_id": "iberian_reentry", "engine": "surrogate", "breakup_alt_km": 72.0},
    )
    assert notam.status_code == 200
    body = notam.json()
    assert "4D-DAOS LAYERED AIRSPACE RELEASE SCHEDULE" in body["notam_text"]
    assert body["aixm_geojson"]["type"] == "FeatureCollection"
    assert len(body["aixm_geojson"]["features"]) > 5


def test_risk_threshold_pareto_rocket_arc_and_unmitigated_pc() -> None:
    relaxed = client.post(
        "/api/simulate",
        json={"scenario_id": "caribbean_breakup", "engine": "surrogate", "risk_threshold_pc": 1e-6},
    ).json()
    strict = client.post(
        "/api/simulate",
        json={"scenario_id": "caribbean_breakup", "engine": "surrogate", "risk_threshold_pc": 1e-8},
    ).json()

    assert strict["economics"]["volume_hours_daos"] > relaxed["economics"]["volume_hours_daos"]
    assert strict["economics"]["max_aircraft_risk_pc"] < 1e-8
    assert relaxed["economics"]["max_aircraft_risk_pc"] < 1e-6

    traj = strict["rocket_trajectory"]
    assert len(traj) >= 10
    assert abs(traj[-1][0] - strict["scenario"]["breakup_lon"]) < 0.05
    assert abs(traj[-1][1] - strict["scenario"]["breakup_lat"]) < 0.05

    rerouted_or_blocked = [
        f for f in strict["flights"] if f["static_status"] == "BLOCKED"
    ]
    assert len(rerouted_or_blocked) > 0
    assert any(f["unmitigated_risk_pc"] > 0.0 for f in rerouted_or_blocked)


def test_global_planes_and_custom_pin_simulation() -> None:
    gp = client.get("/api/global-planes?limit=500")
    assert gp.status_code == 200
    gp_data = gp.json()
    assert "planes" in gp_data
    assert gp_data["returned_count"] == len(gp_data["planes"])

    custom = client.post(
        "/api/simulate",
        json={
            "scenario_id": "custom_global",
            "custom_breakup_lat": 41.0,
            "custom_breakup_lon": 29.0,
            "custom_heading_deg": 90.0,
            "use_live_wind": False,
        },
    )
    assert custom.status_code == 200
    body = custom.json()
    assert body["scenario"]["scenario_id"] == "custom_global"
    assert len(body["hazard_slices"]) >= 5
    assert len(body["rocket_trajectory"]) >= 10
    assert body["economics"]["total_flights"] >= 8
    assert body["economics"]["max_aircraft_risk_pc"] < 1e-7


def test_rerouted_flight_4d_paths_valid_and_smooth() -> None:
    for scen in ("caribbean_breakup", "iberian_reentry"):
        data = client.post(
            "/api/simulate",
            json={"scenario_id": scen, "engine": "surrogate"},
        ).json()
        rerouted = [f for f in data["flights"] if f["daos_status"] in ("REROUTED", "HELD")]
        assert len(rerouted) >= 1
        for f in rerouted:
            pts = f["daos_path_4d"]
            assert len(pts) >= 2
            for lon, lat, alt_m, t_min in pts:
                assert np.isfinite(lon) and -180.0 <= lon <= 180.0
                assert np.isfinite(lat) and -90.0 <= lat <= 90.0
                assert np.isfinite(alt_m) and 1000.0 <= alt_m <= 20000.0
                assert 0.0 <= t_min <= 60.0
            assert f["max_risk_pc"] < 1e-7


def test_cape_canaveral_space_live_and_validation() -> None:
    cape = client.post(
        "/api/simulate",
        json={"scenario_id": "cape_canaveral_abort", "engine": "surrogate", "breakup_alt_km": 62.0},
    )
    assert cape.status_code == 200
    c_data = cape.json()
    assert c_data["scenario"]["scenario_id"] == "cape_canaveral_abort"
    assert c_data["economics"]["total_flights"] >= 50
    assert c_data["economics"]["static_blocked_flights"] >= 15
    assert c_data["economics"]["flights_kept_operational"] >= 10
    assert c_data["economics"]["volume_hours_saved_pct"] >= 50.0
    assert c_data["economics"]["max_aircraft_risk_pc"] < 1e-7

    space = client.get("/api/space/live")
    assert space.status_code == 200
    sp = space.json()
    assert sp["count"] >= 20
    assert len(sp["objects"]) == sp["count"]

    val = client.get("/api/surrogate/validation")
    assert val.status_code == 200
    vd = val.json()
    assert vd["is_loaded"] is True
    assert vd["empirical_coverage_pct"] >= 94.0
    assert len(vd["band_quantiles_km"]) == 4
    assert len(vd["calibration_curve"]) >= 4
