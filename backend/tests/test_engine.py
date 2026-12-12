from __future__ import annotations

import json
import sys
from pathlib import Path
import numpy as np
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.airspace import (
    BAND_INDEX,
    BASE_MARGIN_KM,
    FL_BANDS,
    MC_MARGIN_PATH,
    build_4d_hazard_slices,
    compute_band_reopen_schedule,
    mc_margins,
)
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

        # Debris clears from the top down: the upper cruising band thins out to under 10% of
        # its peak before the surface layer does
        assert _clears_min(slices, "FL360_450") < _clears_min(slices, "SFC_180"), (
            f"{scenario_id} debris did not clear top-down"
        )
        if scenario.summary.event_type == "reentry":
            # A reentry's upper band reopens outright first. After a launch breakup the NASA
            # breakup model's lightest fragments drift for the whole hour, in every band.
            schedule = compute_band_reopen_schedule(slices)
            by_id = {b.band_id: b for b in schedule}
            assert by_id["FL360_450"].reopen_min < by_id["SFC_180"].reopen_min, (
                f"{scenario_id} reopen schedule did not cascade top-down: {schedule}"
            )


# Caribbean flights departing Providenciales, under the debris for the whole hour
PLS_DEPARTURES = {"DAL1790", "BAW2156"}


def _unprotected(data: dict) -> set[str]:
    """Flights above the Pc target. Each must be flagged for controller action, counted as a
    violation, and the plan reported as not compliant."""
    thr = data["engine_metrics"]["risk_threshold_pc"]
    over = [f for f in data["flights"] if f["max_risk_pc"] >= thr]
    for f in over:
        assert "controller action" in f["reroute_note"], f
    econ = data["economics"]
    assert econ["risk_violations"] == len(over)
    assert econ["risk_compliant"] is (len(over) == 0)
    return {f["callsign"] for f in over}


def _clears_min(slices, band_id: str, frac: float = 0.1) -> int:
    """First slot after a band's peak when its hazardous fragments drop under frac of the peak."""
    by_t: dict[int, int] = {}
    for s in slices:
        if s.band_id == band_id:
            by_t[s.time_min] = by_t.get(s.time_min, 0) + s.active_fragments
    timeline = [(t, by_t.get(t, 0)) for t in range(0, 61, 2)]
    peak_t, peak = max(timeline, key=lambda c: c[1])
    return next((t for t, n in timeline if t > peak_t and n < frac * peak), 62)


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
    m = data["engine_metrics"]
    # Both sides measured on this machine: whole surrogate step vs startup Monte Carlo baseline
    assert m["monte_carlo_baseline_ms"] == round(surrogate_engine.mc_baseline_ms, 1) > 0.0
    assert m["speedup_factor"] == round(m["monte_carlo_baseline_ms"] / max(0.5, m["compute_time_ms"]), 1)
    assert m["speedup_factor"] > 2.0
    assert m["conformal_coverage_pct"] >= 94.0


def test_both_scenarios_and_economics_guarantees() -> None:
    for scenario_id in ("caribbean_breakup", "iberian_reentry"):
        for engine in ("surrogate", "monte_carlo"):
            resp = client.post(
                "/api/simulate",
                json={
                    "scenario_id": scenario_id,
                    "engine": engine,
                    "breakup_alt_km": 68.0 if scenario_id == "caribbean_breakup" else 78.0,
                },
            )
            assert resp.status_code == 200
            data = resp.json()
            econ = data["economics"]
            assert econ["total_flights"] >= 50
            assert econ["static_blocked_flights"] >= 15
            assert econ["flights_kept_operational"] >= 10
            # The NASA model's light fragments keep launch-breakup bands closed for the hour. The
            # Caribbean's real winds that evening were light (jet 28 m/s), so its static closure is
            # small and the Monte Carlo margin takes up more of it
            assert econ["volume_hours_saved_pct"] >= (40.0 if scenario_id == "caribbean_breakup" else 50.0)
            assert econ["delay_minutes_saved"] > 0.0
            assert econ["fuel_saved_kg"] > 0.0
            assert econ["co2_saved_kg"] > 0.0
            if scenario_id == "caribbean_breakup":
                # DAL1790 departs Providenciales under the debris, which stays over it for the
                # whole hour (the NASA model's lightest fragments): no option within the hour
                # protects it, so it is flagged for the controller, never hidden
                assert _unprotected(data) == {"DAL1790"}
            else:
                assert econ["max_aircraft_risk_pc"] < 1e-7
                assert econ["risk_compliant"] is True
                assert econ["risk_violations"] == 0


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
        json={"scenario_id": "iberian_reentry", "engine": "surrogate", "breakup_alt_km": 78.0},
    )
    assert notam.status_code == 200
    body = notam.json()
    assert "BAND RELEASE SCHEDULE" in body["notam_text"]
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
    # Only departures from the airport under the debris can be left unprotected
    assert _unprotected(strict) <= PLS_DEPARTURES
    assert _unprotected(relaxed) <= PLS_DEPARTURES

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
    econ = body["economics"]
    assert econ["total_flights"] >= 8
    # Live traffic can include aircraft that no 4D option protects; those must be reported
    thr = body["engine_metrics"]["risk_threshold_pc"]
    flagged = [f for f in body["flights"] if f["max_risk_pc"] >= thr]
    assert econ["risk_violations"] == len(flagged)
    assert econ["risk_compliant"] is (len(flagged) == 0)
    assert econ["max_aircraft_risk_pc"] == max(f["max_risk_pc"] for f in body["flights"])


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
            assert f["max_risk_pc"] < 1e-7 or "controller action" in f["reroute_note"]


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
    # Fewer than in the Caribbean: the NASA model's light fragments hold the bands all hour,
    # and that evening's 59 m/s jet spreads them over more of the Florida departure routes
    assert c_data["economics"]["flights_kept_operational"] >= 6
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
    curve = vd["calibration_curve"]
    # Every point measured on held-out runs at training time (none synthesized)
    assert [pt["nominal_pct"] for pt in curve] == [80.0, 85.0, 90.0, 95.0, 99.0]
    assert curve == surrogate_engine.bundle["calibration_curve"]
    assert next(pt for pt in curve if pt["nominal_pct"] == 95.0)["empirical_pct"] == vd["empirical_coverage_pct"]
    empirical = [pt["empirical_pct"] for pt in curve]
    assert empirical == sorted(empirical)
    assert vd["n_test_slices"] > 1000
    assert vd["mc_baseline_ms"] == round(surrogate_engine.mc_baseline_ms, 1)


# --- Regression tests: NOTAM text, antimeridian handling, stale live-traffic labels ---

import httpx  # noqa: E402

import app.main as main_module  # noqa: E402
from app import global_traffic  # noqa: E402
from app.global_traffic import GlobalTrafficCache, global_traffic_cache  # noqa: E402
from app.physics import lonlat_to_local_km  # noqa: E402


def _offline_planes_refresh(monkeypatch) -> None:
    """Keep custom-pin tests off the network: use whatever snapshot is already held."""
    monkeypatch.setattr(global_traffic_cache, "refresh_if_needed", lambda force_refresh=False: None)


def _iter_lonlat(geometry: dict):
    if geometry["type"] == "Polygon":
        rings = geometry["coordinates"]
    else:
        rings = [ring for poly in geometry["coordinates"] for ring in poly]
    for ring in rings:
        assert ring[0] == ring[-1], "GeoJSON rings must be closed"
        yield from ring


def test_notam_southern_hemisphere_and_selected_criterion(monkeypatch) -> None:
    _offline_planes_refresh(monkeypatch)
    res = client.post(
        "/api/notam",
        json={
            "scenario_id": "custom_global",
            "custom_breakup_lat": -30.0,
            "custom_breakup_lon": 150.0,
            "risk_threshold_pc": 1e-8,
        },
    )
    assert res.status_code == 200
    text = res.json()["notam_text"]
    assert "NEAR 30.00S 150.00E AT 68 KM." in text
    assert "CRITERION: < 1.00E-08" in text


def test_notam_returns_400_on_value_error(monkeypatch) -> None:
    def _boom(_req):
        raise ValueError("bad scenario")

    monkeypatch.setattr(main_module, "_plan", _boom)
    res = client.post("/api/notam", json={"scenario_id": "caribbean_breakup"})
    assert res.status_code == 400
    assert res.json()["detail"] == "bad scenario"


def test_lonlat_to_local_km_wraps_across_antimeridian() -> None:
    x_km, y_km = lonlat_to_local_km(-179.5, 10.0, 10.0, 179.5)
    # 1 degree east at 10N is ~109.5 km, not 359 degrees west
    assert 100.0 < x_km < 120.0
    assert abs(y_km) < 1e-9


def test_antimeridian_pin_geojson_is_valid(monkeypatch) -> None:
    _offline_planes_refresh(monkeypatch)
    res = client.post(
        "/api/notam",
        json={"scenario_id": "custom_global", "custom_breakup_lat": 10.0, "custom_breakup_lon": 179.5},
    )
    assert res.status_code == 200
    features = res.json()["aixm_geojson"]["features"]
    assert features
    for feat in features:
        for lon, lat in _iter_lonlat(feat["geometry"]):
            assert -180.0 <= lon <= 180.0
            assert -90.0 <= lat <= 90.0
    # Hazard volumes straddle the dateline here, so at least one must be split
    assert any(f["geometry"]["type"] == "MultiPolygon" for f in features)


def test_live_flights_across_antimeridian_stay_beside_the_pin(monkeypatch) -> None:
    _offline_planes_refresh(monkeypatch)
    # Westbound traffic just east of the dateline, i.e. at negative longitudes
    planes = [
        [f"TST{i:03d}", "Testland", -179.9 + 0.08 * i, 9.6 + 0.1 * i, 11000.0, 240.0, 270.0]
        for i in range(10)
    ]
    monkeypatch.setattr(global_traffic_cache, "_planes", planes)
    monkeypatch.setattr(global_traffic_cache, "_source", "opensky-global-cached")

    from app.models import SimulationRequest

    sim = main_module._run_simulation(
        SimulationRequest(
            scenario_id="custom_global",
            custom_breakup_lat=10.0,
            custom_breakup_lon=179.5,
            engine="monte_carlo",
            use_live_flights=True,  # as the UI sends for a pin
        )
    )
    assert sim.engine_metrics.flight_source == "opensky-global-cached"
    test_flights = [f for f in sim.flights if f.callsign.startswith("TST")]
    assert test_flights
    for f in test_flights:
        for lon, _lat, _alt, _t in f.original_path_4d + f.daos_path_4d:
            # Paths must be continuous with the hazard slices around lon 179.5
            assert abs(lon - 179.5) < 30.0


def test_failed_refresh_stops_reporting_live(monkeypatch) -> None:
    class _OfflineClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        def __enter__(self):
            raise httpx.ConnectError("offline")

        def __exit__(self, *exc) -> bool:
            return False

    cache = GlobalTrafficCache()
    cache._planes = [["TST001", "Testland", 10.0, 50.0, 11000.0, 240.0, 90.0]]
    cache._source = "opensky-global-live"
    monkeypatch.setattr(global_traffic.httpx, "Client", _OfflineClient)

    cache.refresh_if_needed(force_refresh=True)
    assert cache._source == "opensky-global-cached"
    assert cache.get_global_planes(limit=100)["source"] == "opensky-global-cached"


# --- Regression tests: risk, coverage and margins are computed, not capped or hardcoded ---

from app.models import HazardSlice  # noqa: E402
from app.risk import ALPHA_MISCOVERAGE, pc_from_expected_impacts, slice_impact_rate_per_min  # noqa: E402
from app.scenarios import FlightSeed  # noqa: E402
from app.traffic import evaluate_traffic_and_economics  # noqa: E402


def test_slice_risk_comes_from_fragment_density() -> None:
    data = client.post(
        "/api/simulate", json={"scenario_id": "caribbean_breakup", "engine": "monte_carlo"}
    ).json()
    values = set()
    for sl in data["hazard_slices"]:
        rate = slice_impact_rate_per_min(sl["active_fragments"], sl["area_km2"], sl["lower_m"], sl["upper_m"])
        assert sl["peak_risk_pc"] == float(f"{pc_from_expected_impacts(rate):.2e}")
        assert sl["boundary_risk_pc"] == float(f"{pc_from_expected_impacts(ALPHA_MISCOVERAGE * rate):.2e}")
        values.add(sl["peak_risk_pc"])
    assert len(values) > 10  # varies with density, no clamped constant


def test_unprotectable_flight_is_reported_above_target() -> None:
    """A flight boxed in by debris in every band, all hour, must show its real Pc and fail."""
    scenario = SCENARIOS["caribbean_breakup"]
    lat0 = scenario.summary.breakup_lat
    lon0 = scenario.summary.breakup_lon
    box = [
        [lon0 - 6.0, lat0 - 6.0], [lon0 + 6.0, lat0 - 6.0],
        [lon0 + 6.0, lat0 + 6.0], [lon0 - 6.0, lat0 + 6.0], [lon0 - 6.0, lat0 - 6.0],
    ]
    from app.airspace import FL_BANDS

    slices = [
        HazardSlice(
            time_min=t, band_id=b.band_id, band_label=b.band_label,
            lower_fl=b.lower_fl, upper_fl=b.upper_fl, lower_m=b.lower_m, upper_m=b.upper_m,
            polygon_lonlat=box, area_km2=1.6e6, active_fragments=2000,
            peak_risk_pc=0.0, conformal_margin_km=40.0,
        )
        for t in range(0, 62, 2)
        for b in FL_BANDS
    ]
    flight = FlightSeed(
        callsign="BOXED1", airline="Test", aircraft_type="A320", origin="AAA", destination="BBB",
        orig_lat=lat0, orig_lon=lon0 - 2.0, dest_lat=lat0, dest_lon=lon0 + 2.0,
        cruise_fl=340, start_min=-5.0, speed_km_min=14.0, is_widebody=False,
    )
    results, econ = evaluate_traffic_and_economics(
        scenario=scenario, slices=slices, static_polygon_lonlat=box, static_area_km2=1.6e6,
        flights_override=[flight], risk_threshold_pc=1e-7,
    )
    assert len(results) == 1
    f = results[0]
    assert f.max_risk_pc >= 1e-7
    assert "needs controller action" in f.reroute_note
    assert econ.risk_compliant is False
    assert econ.risk_violations == 1
    assert econ.max_aircraft_risk_pc == f.max_risk_pc


def test_conformal_margin_never_below_calibrated() -> None:
    def margin(pc: float) -> dict:
        return client.post(
            "/api/simulate",
            json={"scenario_id": "caribbean_breakup", "engine": "surrogate", "risk_threshold_pc": pc},
        ).json()["engine_metrics"]

    relaxed, nominal, strict = margin(1e-6), margin(1e-7), margin(1e-8)
    # A looser target must not shrink the margin below q-hat (coverage would no longer hold)
    assert relaxed["conformal_margin_km"] == nominal["conformal_margin_km"]
    assert strict["conformal_margin_km"] > nominal["conformal_margin_km"]
    assert relaxed["conformal_coverage_pct"] == nominal["conformal_coverage_pct"]


def test_monte_carlo_margins_are_calibrated_against_independent_runs() -> None:
    q_by_band, coverage = mc_margins("launch_anomaly")
    # Calibrated, not the old fixed 14 km, and measured on held-out pairs of runs
    assert coverage is not None and coverage >= 95.0
    assert all(q > BASE_MARGIN_KM for q in q_by_band)
    sim = client.post(
        "/api/simulate", json={"scenario_id": "caribbean_breakup", "engine": "monte_carlo"}
    ).json()
    m = sim["engine_metrics"]
    assert m["engine_used"] == "monte_carlo"
    assert m["conformal_coverage_pct"] == coverage
    u = m["effective_uncertainty_scale"]
    for sl in sim["hazard_slices"]:
        b = BAND_INDEX[sl["band_id"]]
        assert math.isclose(sl["conformal_margin_km"], round(q_by_band[b] * u, 2), abs_tol=0.02)
    # A reentry is not split laterally, so it claims no calibrated lateral margin
    re = client.post("/api/simulate", json={"scenario_id": "iberian_reentry"}).json()["engine_metrics"]
    assert re["conformal_coverage_pct"] is None


# --- Surrogate everywhere (heading-invariant) and backend sensor fusion ---

import math  # noqa: E402

from shapely.geometry import Point, Polygon  # noqa: E402

from app.ml_surrogate import from_track_frame, to_track_frame, track_frame_angle  # noqa: E402
from app.models import WindLayer  # noqa: E402
from app.physics import local_km_to_lonlat  # noqa: E402
from app.scenarios import build_custom_scenario  # noqa: E402
from app.sensors import SIGMA_ALL_LOCKED_KM, fuse_uncertainty  # noqa: E402


def test_track_frame_round_trip_and_axes() -> None:
    phi = track_frame_angle(90.0)  # flying due east: along-track = +x
    xa, xl = to_track_frame(10.0, 0.0, phi)
    assert math.isclose(xa, 10.0, abs_tol=1e-9) and math.isclose(xl, 0.0, abs_tol=1e-9)
    phi = track_frame_angle(0.0)  # flying north: east is to the right (negative left)
    xa, xl = to_track_frame(10.0, 0.0, phi)
    assert math.isclose(xa, 0.0, abs_tol=1e-9) and math.isclose(xl, -10.0, abs_tol=1e-9)
    for hdg in (0.0, 37.0, 108.0, 250.0):
        phi = track_frame_angle(hdg)
        x, y = from_track_frame(*to_track_frame(3.0, -7.0, phi), phi)
        assert math.isclose(x, 3.0, abs_tol=1e-9) and math.isclose(y, -7.0, abs_tol=1e-9)


def test_surrogate_serves_cape_and_dropped_pins(monkeypatch) -> None:
    _offline_planes_refresh(monkeypatch)
    cape = client.post("/api/simulate", json={"scenario_id": "cape_canaveral_abort", "engine": "surrogate"}).json()
    assert cape["engine_metrics"]["engine_used"] == "surrogate"
    assert cape["engine_metrics"]["engine_note"] is None
    pin = client.post(
        "/api/simulate",
        json={
            "scenario_id": "custom_global",
            "engine": "surrogate",
            "custom_breakup_lat": -20.0,
            "custom_breakup_lon": 60.0,
            "custom_heading_deg": 200.0,
        },
    ).json()
    assert pin["engine_metrics"]["engine_used"] == "surrogate"
    assert pin["engine_metrics"]["conformal_coverage_pct"] is not None
    assert pin["engine_metrics"]["speedup_factor"] > 2.0


def test_surrogate_hazard_drifts_along_the_flight_heading() -> None:
    """Geometry is predicted in the along-track frame and rotated back: for any heading the
    debris at T+20 sits downrange along that heading (a sign or axis error would not)."""
    for hdg in (15.0, 135.0, 260.0):
        scen = build_custom_scenario(lat=0.0, lon=0.0, heading_deg=hdg)
        calm = [w.model_copy(update={"u_ms": 0.0, "v_ms": 0.0}) for w in scen.cached_wind]
        slices, *_ = surrogate_engine.predict(
            scenario=scen,
            wind_profile=calm,
            wind_speed_multiplier=1.0,
            wind_dir_offset_deg=0.0,
            breakup_alt_km=68.0,
            uncertainty_scale=1.0,
        )
        sl = next(s for s in slices if s.time_min == 20)
        c = Polygon(sl.polygon_lonlat).centroid
        bearing = math.degrees(math.atan2(c.x, c.y)) % 360.0  # near (0, 0): lon ~ east, lat ~ north
        assert abs((bearing - hdg + 180.0) % 360.0 - 180.0) < 20.0, (hdg, bearing)


def test_surrogate_contains_monte_carlo_debris_for_cape() -> None:
    """The scenario the old model was never trained on: the surrogate's conformal volumes
    must hold nearly all of the reference Monte Carlo's hazardous fragments."""
    scen = SCENARIOS["cape_canaveral_abort"]
    slices, *_ = surrogate_engine.predict(
        scenario=scen,
        wind_profile=scen.cached_wind,
        wind_speed_multiplier=1.0,
        wind_dir_offset_deg=0.0,
        breakup_alt_km=62.0,
        uncertainty_scale=1.0,
    )
    polys = {(s.time_min, s.band_id): Polygon(s.polygon_lonlat) for s in slices}
    phys = run_monte_carlo_dispersion(scen, scen.cached_wind, breakup_alt_km=62.0, num_fragments=2400)
    from app.airspace import FL_BANDS, VERTICAL_WINDOW_PAD_M

    total = inside = 0
    for frame in phys.frames:
        for band in FL_BANDS:
            mask = (
                frame.hazardous
                & (frame.alt_m >= max(1.0, band.lower_m - VERTICAL_WINDOW_PAD_M))
                & (frame.alt_m <= band.upper_m + VERTICAL_WINDOW_PAD_M)
            )
            if int(mask.sum()) < 3:
                continue
            poly = polys.get((frame.time_min, band.band_id))
            total += int(mask.sum())
            if poly is None:
                continue
            for lo, la in zip(frame.lon[mask], frame.lat[mask]):
                inside += poly.covers(Point(float(lo), float(la)))
    assert total > 1000
    assert inside / total >= 0.97, inside / total


def test_out_of_range_inputs_fall_back_to_monte_carlo(monkeypatch) -> None:
    _offline_planes_refresh(monkeypatch)
    extreme = [
        WindLayer(alt_m=w.alt_m, u_ms=180.0, v_ms=0.0, speed_kt=350.0, dir_deg=270.0)
        for w in SCENARIOS["iberian_reentry"].cached_wind
    ]
    monkeypatch.setattr(main_module, "fetch_live_wind_at_coords", lambda lat, lon: (extreme, "test-extreme"))
    res = client.post(
        "/api/simulate",
        json={
            "scenario_id": "custom_global",
            "engine": "surrogate",
            "custom_breakup_lat": 10.0,
            "custom_breakup_lon": 10.0,
            "use_live_wind": True,
        },
    ).json()
    m = res["engine_metrics"]
    assert m["engine_used"] == "monte_carlo"
    assert "training range" in m["engine_note"]
    # The Monte Carlo fallback reports its own calibrated coverage, not the surrogate's
    assert m["conformal_coverage_pct"] == mc_margins("launch_anomaly")[1]


def test_sensor_fusion_inverse_variance() -> None:
    all_on = {"operator_telemetry": True, "primary_radar": True, "space_ir": True}
    assert math.isclose(fuse_uncertainty(1.0, all_on).effective_scale, 1.0)
    assert math.isclose(fuse_uncertainty(1.0, all_on).sigma_km, SIGMA_ALL_LOCKED_KM)
    no_telem = fuse_uncertainty(1.0, {**all_on, "operator_telemetry": False})
    radar_only = fuse_uncertainty(1.0, {"operator_telemetry": False, "primary_radar": True, "space_ir": False})
    none = fuse_uncertainty(1.0, {k: False for k in all_on})
    assert 1.0 < no_telem.effective_scale < radar_only.effective_scale < none.effective_scale
    # Telemetry is the most precise sensor, so losing it costs more than losing IR
    no_ir = fuse_uncertainty(1.0, {**all_on, "space_ir": False})
    assert no_ir.effective_scale < no_telem.effective_scale
    # Nothing locked: prior only, 2.5 km vs ~0.99 km, limited to the modelled range
    assert math.isclose(none.sigma_km, 2.5)
    assert none.effective_scale == 2.5 and none.capped
    # No sensor state sent: the request's scale is used unchanged
    assert fuse_uncertainty(1.7, None).effective_scale == 1.7


def test_lost_sensors_widen_the_routed_volumes() -> None:
    def run(sensors: dict) -> dict:
        return client.post(
            "/api/simulate",
            json={"scenario_id": "caribbean_breakup", "engine": "surrogate", "sensors": sensors},
        ).json()

    locked = run({"operator_telemetry": True, "primary_radar": True, "space_ir": True})
    lost = run({"operator_telemetry": False, "primary_radar": True, "space_ir": False})
    lm, xm = locked["engine_metrics"], lost["engine_metrics"]
    assert lm["effective_uncertainty_scale"] == 1.0 and lm["sensor_sigma_km"] < xm["sensor_sigma_km"]
    assert xm["effective_uncertainty_scale"] > 1.4
    assert xm["conformal_margin_km"] > lm["conformal_margin_km"]
    area = lambda d: sum(s["area_km2"] for s in d["hazard_slices"])  # noqa: E731
    assert area(lost) > area(locked)
    # Routing runs against these same volumes, so the target still holds (apart from
    # departures under the debris, see test_both_scenarios_and_economics_guarantees)
    assert _unprotected(lost) <= PLS_DEPARTURES


# --- Uncontrolled reentry: orbital entry, burn-up and the reentry window ---------------

from app.physics import EARTH_RADIUS_M, GRAVITY_MS2, effective_gravity  # noqa: E402


def _along_track_extent_km(sim: dict) -> tuple[float, float]:
    """Min/max distance of every hazard-slice vertex along the vehicle heading."""
    s = sim["scenario"]
    h = math.radians(s["heading_deg"])
    lo, hi = math.inf, -math.inf
    for sl in sim["hazard_slices"]:
        pts = np.array(sl["polygon_lonlat"], dtype=np.float64)
        xk, yk = lonlat_to_local_km(pts[:, 0], pts[:, 1], s["breakup_lat"], s["breakup_lon"])
        along = xk * math.sin(h) + yk * math.cos(h)
        lo, hi = min(lo, float(along.min())), max(hi, float(along.max()))
    return lo, hi


def test_effective_gravity_vanishes_at_orbital_speed() -> None:
    z = np.array([78_000.0])
    v_orbit_sq = GRAVITY_MS2 * (EARTH_RADIUS_M + z)
    assert abs(effective_gravity(v_orbit_sq, z)[0]) < 1e-9
    # A launch breakup at ~2 km/s keeps ~94% of g; nothing moving keeps all of it
    assert 0.9 * GRAVITY_MS2 < effective_gravity(np.array([2000.0**2]), z)[0] < 0.95 * GRAVITY_MS2
    assert effective_gravity(np.array([0.0]), z)[0] == GRAVITY_MS2


def test_reentry_is_orbital_and_runs_monte_carlo() -> None:
    sim = client.post(
        "/api/simulate", json={"scenario_id": "iberian_reentry", "engine": "surrogate", "breakup_alt_km": 78.0}
    ).json()
    s, m, w = sim["scenario"], sim["engine_metrics"], sim["reentry_window"]
    assert s["event_type"] == "reentry" and s["initial_speed_ms"] > 7000.0
    # The surrogate is trained on launch breakups only, so a reentry says why it ran MC
    assert m["engine_used"] == "monte_carlo" and "reentries" in m["engine_note"]
    # Default plan: predicted 15 min ahead -> +/-3 min, ~7.3 km/s along the ground track
    assert w["lead_min"] == 15.0 and w["half_width_min"] == 3.0
    assert 7.0 < w["ground_speed_kms"] < 7.5
    assert math.isclose(w["along_track_km"], w["ground_speed_kms"] * 180.0, rel_tol=0.01)
    assert len(w["track_lonlat"]) == 3
    assert sim["economics"]["risk_compliant"] is True
    # Launch scenarios carry no reentry window
    car = client.post("/api/simulate", json={"scenario_id": "caribbean_breakup"}).json()
    assert car["reentry_window"] is None and car["scenario"]["event_type"] == "launch_anomaly"


def test_reentry_window_widens_the_hazard_along_track_and_in_time() -> None:
    def run(lead: float) -> dict:
        return client.post(
            "/api/simulate",
            json={"scenario_id": "iberian_reentry", "engine": "monte_carlo", "breakup_alt_km": 78.0, "reentry_lead_min": lead, "replan_on_breakup": False},
        ).json()

    seen, near, far = run(0.0), run(5.0), run(30.0)
    assert seen["reentry_window"]["half_width_min"] == 0.0
    assert far["reentry_window"]["half_width_min"] == 6.0
    lo0, hi0 = _along_track_extent_km(seen)
    lo30, hi30 = _along_track_extent_km(far)
    # Near orbital speed the curved Earth falls away under the debris, so dense pieces
    # land well over 1,000 km downrange (~1,760 km here; ~780 km with flat-Earth gravity)
    assert hi0 > 1200.0
    # +/-6 min at ~7.3 km/s is +/-2,600 km of track: the hazard has to cover most of it
    span_gain = (hi30 - lo30) - (hi0 - lo0)
    assert span_gain > 0.6 * 2.0 * far["reentry_window"]["along_track_km"]
    # Wider window: bigger static closure, later last reopening
    areas = [d["economics"]["static_area_km2"] for d in (seen, near, far)]
    assert areas[0] < areas[1] < areas[2]
    last = lambda d: max(b["reopen_min"] for b in d["band_reopen_schedule"])  # noqa: E731
    assert last(far) > last(seen)
    seeds = {f.callsign: f for f in SCENARIOS["iberian_reentry"].flights}
    for d in (seen, near, far):
        assert d["economics"]["volume_hours_saved_pct"] > 60.0
        # The only flights left above target were already airborne when the plan was made
        w = d["reentry_window"]
        plan_lead = w["lead_min"] - w["half_width_min"]
        for f in d["flights"]:
            if f["max_risk_pc"] >= 1e-7:
                assert seeds[f["callsign"]].start_min <= -plan_lead
                assert "controller action" in f["reroute_note"]
    assert far["economics"]["risk_compliant"] is True


def test_reentry_fragments_wait_for_breakup_and_light_ones_burn_up() -> None:
    scen = SCENARIOS["iberian_reentry"]
    phys = run_monte_carlo_dispersion(
        scen, scen.cached_wind, breakup_alt_km=78.0, num_fragments=1500, release_window_min=6.0
    )
    # T+0 is the earliest possible breakup: almost nothing has broken up yet
    assert len(phys.particle_frames[0].points) <= 3
    assert int(phys.frames[0].hazardous.sum()) <= 3
    # Ultra-light skin and tiles never survive an orbital reentry in this model
    for frame in phys.frames:
        assert not np.any(frame.hazardous & (frame.mass_class == 3))
    # Without a window (breakup observed) everything starts together at T+0
    seen = run_monte_carlo_dispersion(scen, scen.cached_wind, breakup_alt_km=78.0, num_fragments=1500)
    assert len(seen.particle_frames[0].points) > 20


def test_fragment_events_burn_up_in_the_air_and_impact_at_the_surface() -> None:
    reentry = SCENARIOS["iberian_reentry"]
    phys = run_monte_carlo_dispersion(reentry, reentry.cached_wind, breakup_alt_km=78.0)
    burnups = [e for e in phys.fragment_events if e.kind == "burnup"]
    impacts = [e for e in phys.fragment_events if e.kind == "impact"]
    assert burnups and impacts
    assert len(burnups) + len(impacts) <= 210  # at most one ending per drawn fragment
    times = [e.time_min for e in phys.fragment_events]
    assert times == sorted(times)
    for e in burnups:
        # Gone high up, while still fast, at the end of a path that starts at the breakup
        assert e.alt_m > 20000.0 and e.speed_ms > 1000.0
        assert e.path[0][3] == 0.0 and e.path[-1][3] == e.time_min
        assert e.path[-1][:3] == [e.lon, e.lat, e.alt_m]
    for e in impacts:
        assert e.alt_m == 0.0 and 0.0 < e.time_min <= 60.0 and not e.path
        assert e.mass_class != 3  # ultra-light pieces never survive a reentry here
    # Particle points carry speed (orbital at the breakup), then the fragment's index and mass
    assert all(len(p) == 7 and p[4] > 6000.0 for p in phys.particle_frames[0].points)

    # A launch breakup has no burn-ups; its drawn pieces land slowly, at terminal speed
    launch = SCENARIOS["caribbean_breakup"]
    phys = run_monte_carlo_dispersion(launch, launch.cached_wind, breakup_alt_km=68.0)
    assert phys.fragment_events and all(e.kind == "impact" for e in phys.fragment_events)
    assert max(e.speed_ms for e in phys.fragment_events) < 400.0
    # A drawn fragment keeps its index and mass from frame to frame, and the six intact
    # engines are among those drawn
    mass_of: dict[int, float] = {}
    for f in phys.particle_frames:
        ids = [int(p[5]) for p in f.points]
        assert len(ids) == len(set(ids))
        for p in f.points:
            assert mass_of.setdefault(int(p[5]), p[6]) == p[6]
    assert sum(1 for m in mass_of.values() if m >= 1000.0) == 6

    # The ML engine's preview reports its impacts too
    body = client.post("/api/simulate", json={"scenario_id": "caribbean_breakup", "engine": "surrogate"}).json()
    assert body["fragment_events"] and all(e["kind"] == "impact" for e in body["fragment_events"])
    assert all(len(p) == 7 for p in body["debris_frames"][0]["points"])
    # Its drawn pieces include the six intact engines too
    assert len({p[5] for p in body["debris_frames"][0]["points"] if p[6] >= 1000.0}) == 6


def test_reentry_notam_states_the_window() -> None:
    body = client.post(
        "/api/notam",
        json={"scenario_id": "iberian_reentry", "engine": "monte_carlo", "breakup_alt_km": 78.0, "reentry_lead_min": 30},
    ).json()
    assert "UNCONTROLLED REENTRY" in body["notam_text"]
    assert "BREAKUP WINDOW T+00 TO T+12M (+/-6 MIN, PREDICTED 30 MIN AHEAD)" in body["notam_text"]


# --- Independent safety check, and what it made us fix ---

import shapely  # noqa: E402

from app.physics import _deterministic_seed  # noqa: E402


def _contained_pct(plan_slices, origin, check_run) -> float:
    """Share of the check run's fragment positions inside the plan slice for their slot."""
    polys = {}
    for sl in plan_slices:
        a = np.asarray(sl.polygon_lonlat)
        x, y = lonlat_to_local_km(a[:, 0], a[:, 1], *origin)
        polys[(sl.time_min, sl.band_id)] = shapely.make_valid(Polygon(np.column_stack([x, y])))
    total = inside = 0
    for snap in check_run.snapshots:
        if snap.time_s >= 3600:
            continue
        slot = int(snap.time_s // 120) * 2
        for band in FL_BANDS:
            m = (snap.alt_m >= band.lower_m) & (snap.alt_m < band.upper_m)
            total += int(m.sum())
            poly = polys.get((slot, band.band_id))
            if poly is not None:
                inside += int(shapely.contains_xy(poly, snap.x_km[m], snap.y_km[m]).sum())
    return 100.0 * inside / total


def test_slices_sweep_the_whole_slot_so_fast_debris_stays_inside() -> None:
    scen = SCENARIOS["iberian_reentry"]
    s = scen.summary
    origin = (s.breakup_lat, s.breakup_lon)
    plan = run_monte_carlo_dispersion(scen, scen.cached_wind, breakup_alt_km=78.0)
    instants = run_monte_carlo_dispersion(scen, scen.cached_wind, breakup_alt_km=78.0, snapshot_interval_s=None)
    seed = _deterministic_seed("iberian_reentry|test-check", 1.0, 0.0, 78.0, 1.0, 4800)
    check = run_monte_carlo_dispersion(
        scen, scen.cached_wind, breakup_alt_km=78.0, num_fragments=4800, seed_override=seed
    )
    swept, _, _ = build_4d_hazard_slices(plan)
    instant, _, _ = build_4d_hazard_slices(instants)
    # Reentry debris still moves fast in controlled airspace: a volume drawn around where
    # it is at the start of its 2-minute slot misses ~15% of it; sweeping the slot does not
    assert _contained_pct(instant, origin, check) < 90.0
    assert _contained_pct(swept, origin, check) >= 95.0


def test_safety_check_replays_three_plans_on_an_independent_run() -> None:
    for body in (
        {"scenario_id": "caribbean_breakup", "engine": "surrogate"},
        {"scenario_id": "cape_canaveral_abort", "engine": "monte_carlo"},
        # The forecast plan, with its +/- 3 min window (the re-planned one is checked further down)
        {"scenario_id": "iberian_reentry", "reentry_lead_min": 15.0, "replan_on_breakup": False},
    ):
        c = client.post("/api/safety-check", json=body).json()
        assert c["check_fragments"] == 2 * c["plan_fragments"]
        plans = {p["plan"]: p for p in c["plans"]}
        assert set(plans) == {"do_nothing", "static", "dynamic"}
        # The hazard is real: on their filed routes some flights are over the target
        assert plans["do_nothing"]["flights_over_target"] > 0
        # The 4D plan holds on debris it never saw, and keeps more flights in the air
        dyn = plans["dynamic"]
        assert c["passed"] is True
        assert dyn["flights_over_target"] == 0 and dyn["flights_within_separation"] == 0
        assert dyn["max_pc"] < c["risk_threshold_pc"]
        assert dyn["flights_flying"] > plans["static"]["flights_flying"]
        assert c["contained_pct"] >= c["containment_target_pct"]


def test_safety_check_locates_the_near_misses_the_plan_avoids() -> None:
    body = {"scenario_id": "cape_canaveral_abort", "engine": "monte_carlo"}
    sim = client.post("/api/simulate", json=body).json()
    c = client.post("/api/safety-check", json=body).json()
    plans = {p["plan"]: p for p in c["plans"]}
    misses = c["near_misses"]
    # One per filed route inside separation, closest first
    assert misses and len(misses) == plans["do_nothing"]["flights_within_separation"]
    assert [m["miss_km"] for m in misses] == sorted(m["miss_km"] for m in misses)
    assert round(misses[0]["miss_km"], 1) == plans["do_nothing"]["closest_km"]
    status = {f["callsign"]: f["daos_status"] for f in sim["flights"]}
    for m in misses:
        assert 0.0 <= m["miss_km"] < 9.26 and 0.0 < m["time_min"] < 60.0
        assert abs(m["alt_m"] - m["debris_alt_m"]) <= 304.8 + 1.0
        # The two positions are the stated distance apart
        cos_lat = np.cos(np.radians(m["lat"]))
        d_km = 111.2 * np.hypot((m["debris_lon"] - m["lon"]) * cos_lat, m["debris_lat"] - m["lat"])
        assert abs(d_km - m["miss_km"]) < 0.05
        # The plan moved every one of them, well clear
        assert m["plan_status"] == status[m["callsign"]] != "CLEAR"
        assert m["plan_closest_km"] is None or m["plan_closest_km"] > 9.26


def test_safety_check_catches_a_plan_built_without_a_margin(monkeypatch) -> None:
    # Volumes with no margin at all fail on an independent run: the check is not a rubber stamp
    real = main_module.build_4d_hazard_slices

    def no_margin(phys, **kw):
        kw["margin_km_by_band"] = [0.0] * len(FL_BANDS)
        return real(phys, **kw)

    monkeypatch.setattr(main_module, "build_4d_hazard_slices", no_margin)
    c = client.post(
        "/api/safety-check", json={"scenario_id": "cape_canaveral_abort", "engine": "monte_carlo"}
    ).json()
    assert c["passed"] is False
    dyn = next(p for p in c["plans"] if p["plan"] == "dynamic")
    assert dyn["flights_over_target"] > 0 and dyn["max_pc"] >= c["risk_threshold_pc"]


def test_reentry_closes_only_the_stretches_of_the_footprint_debris_is_crossing() -> None:
    from shapely.geometry import Polygon

    sim = client.post("/api/simulate", json={"scenario_id": "iberian_reentry", "replan_on_breakup": False}).json()
    static = Polygon(sim["static_closure_polygon"]).buffer(0.01)
    static_km2 = sim["economics"]["static_area_km2"]
    closed: dict[tuple[int, str], float] = {}
    for sl in sim["hazard_slices"]:
        # Every closure is a piece of the static footprint, never wider
        assert Polygon(sl["polygon_lonlat"]).difference(static).area < 1e-9
        key = (sl["time_min"], sl["band_id"])
        closed[key] = closed.get(key, 0.0) + sl["area_km2"]
    assert max(closed.values()) <= static_km2 * 1.001
    # As debris falls along the track, stretches behind it reopen
    assert min(closed.values()) < 0.25 * static_km2
    assert sim["economics"]["volume_hours_saved_pct"] > 60.0
    # Upper bands clear first, and each band reopens before the hour is out
    reopen = [b["reopen_min"] for b in sim["band_reopen_schedule"]]
    assert reopen == sorted(reopen) and reopen[-1] < 60


def test_flights_not_yet_departed_at_planning_time_can_be_held_on_the_ground() -> None:
    # IBE3472 leaves Madrid 2 min before T+0, under the breakup. A forecast 15 min ahead is
    # made 12 min before T+0, while it is still at the gate
    sim = client.post("/api/simulate", json={"scenario_id": "iberian_reentry", "reentry_lead_min": 15.0, "replan_on_breakup": False}).json()
    ibe = next(f for f in sim["flights"] if f["callsign"] == "IBE3472")
    assert ibe["reroute_note"].startswith("Ground hold") and ibe["max_risk_pc"] < 1e-7


def test_notam_reports_the_independent_check() -> None:
    text = client.post("/api/notam", json={"scenario_id": "caribbean_breakup"}).json()["notam_text"]
    assert "INDEPENDENT CHECK (4,800 FRAGMENTS, NEW RANDOM SEED): PASSED." in text
    assert "0 AIRCRAFT WITHIN 5 NM / 1,000 FT OF DEBRIS" in text



from app.traffic import paths_agree_until  # noqa: E402


def test_reentry_replans_on_the_breakup_seen_and_still_passes_the_check() -> None:
    body = {"scenario_id": "iberian_reentry", "reentry_lead_min": 15.0, "replan_on_breakup": False}
    forecast = client.post("/api/simulate", json=body).json()
    live = client.post("/api/simulate", json={**body, "replan_on_breakup": True}).json()
    w = live["reentry_window"]
    # Breakup on time at T+3 (half a +/-3 min window), seen within a minute: re-issued at T+4
    assert w["observed_breakup_min"] == 3.0 and w["replan_min"] == 4.0
    assert forecast["reentry_window"]["replan_min"] is None
    # Until the re-plan the forecast closures stand; after it, far less stays closed
    key = lambda sl: (sl["time_min"], sl["band_id"], sl["area_km2"])  # noqa: E731
    before = lambda d: sorted(key(sl) for sl in d["hazard_slices"] if sl["time_min"] < 4)  # noqa: E731
    assert before(live) == before(forecast)
    assert live["economics"]["volume_hours_saved_pct"] > forecast["economics"]["volume_hours_saved_pct"] + 15.0
    assert live["economics"]["static_area_km2"] == forecast["economics"]["static_area_km2"]
    # A flight is only re-cleared if it flew the same route as the forecast plan gave it until T+4
    first = {f["callsign"]: f for f in forecast["flights"]}
    recleared = [f for f in live["flights"] if "re-plan" in f["reroute_note"]]
    assert recleared
    for f in live["flights"]:
        if f["daos_path_4d"] != first[f["callsign"]]["daos_path_4d"]:
            assert paths_agree_until(first[f["callsign"]]["daos_path_4d"], f["daos_path_4d"], 4.0)
        if f["max_risk_pc"] > 1e-7:
            assert "controller action" in f["reroute_note"]
    # Replayed on an independent run of the breakup seen
    check = client.post("/api/safety-check", json={**body, "replan_on_breakup": True}).json()
    assert check["passed"] is True and check["contained_pct"] >= 99.0
    notam = client.post("/api/notam", json={**body, "replan_on_breakup": True}).json()["notam_text"]
    assert "AMENDED T+04M: BREAKUP OBSERVED T+3M" in notam


def test_ascent_climbs_from_the_pad_to_the_breakup() -> None:
    import math

    body = client.post(
        "/api/simulate",
        json={"scenario_id": "cape_canaveral_abort", "engine": "surrogate", "breakup_alt_km": 62.0},
    ).json()
    ascent = body["ascent"]
    scen = body["scenario"]
    assert ascent["launch_site"] == "LC-39A"
    pts = ascent["points"]
    # From the pad on the ground at liftoff ...
    assert pts[0][2] == 0.0 and abs(pts[0][3] + ascent["duration_s"]) < 0.01
    assert abs(pts[0][0] - scen["launch_site"]["lon"]) < 1e-3
    assert abs(pts[0][1] - scen["launch_site"]["lat"]) < 1e-3
    # ... to the breakup point, height and speed at T+0
    assert pts[-1][:2] == [scen["breakup_lon"], scen["breakup_lat"]]
    assert pts[-1][2] == 62000.0 and pts[-1][3] == 0.0
    assert abs(pts[-1][4] - math.hypot(scen["initial_speed_ms"], scen["initial_vz_ms"])) < 2.0
    assert body["rocket_trajectory"][-1] == pts[-1][:3]
    # Time runs forward, and the climb crests only just above the breakup
    assert all(b[3] > a[3] for a, b in zip(pts, pts[1:]))
    assert max(p[2] for p in pts) < 62000.0 * 1.03
    assert 60.0 < ascent["duration_s"] < 300.0

    # No pad in the scenario: the climb starts up-track; reentries have none
    carib = client.post("/api/simulate", json={"scenario_id": "caribbean_breakup", "engine": "surrogate"}).json()
    assert carib["ascent"]["launch_site"] is None and carib["ascent"]["points"][0][2] == 0.0
    iberia = client.post("/api/simulate", json={"scenario_id": "iberian_reentry", "engine": "surrogate"}).json()
    assert iberia["ascent"] is None


def test_debris_footprint_records_every_surviving_fragment() -> None:
    import math

    for engine, scenario_id in [
        ("monte_carlo", "caribbean_breakup"),
        ("surrogate", "caribbean_breakup"),
        ("monte_carlo", "iberian_reentry"),
    ]:
        body = client.post("/api/simulate", json={"scenario_id": scenario_id, "engine": engine}).json()
        fp = body["debris_footprint"]
        impacts = fp["impacts"]
        # Every surviving fragment, not only the ~150-210 drawn in the air
        assert len(impacts) > 400 and len(impacts) <= fp["fragments"]
        assert len(impacts) > len([e for e in body["fragment_events"] if e["kind"] == "impact"])
        # In time order, within the hour, on the surface near the scenario
        times = [p[2] for p in impacts]
        assert times == sorted(times) and 0.0 < times[0] and times[-1] <= 60.0
        lat0 = body["scenario"]["breakup_lat"]
        lon0 = body["scenario"]["breakup_lon"]
        for lon, lat, _, cls in impacts:
            assert cls in (0, 1, 2, 3)
            dx = (lon - lon0) * 111.2 * math.cos(math.radians(lat0))
            dy = (lat - lat0) * 111.2
            assert math.hypot(dx, dy) < 3000.0
    # The Monte Carlo footprint counts the fragments the survival table keeps
    iberia = client.post("/api/simulate", json={"scenario_id": "iberian_reentry", "engine": "monte_carlo"}).json()
    assert iberia["debris_footprint"]["fragments"] < 2400


def test_request_defaults_match_the_ui() -> None:
    # Left out, the breakup altitude is the scenario's own (Cape 62 km), as the UI sends it
    for scenario_id, alt in (("cape_canaveral_abort", 62.0), ("iberian_reentry", 78.0)):
        implicit = client.post("/api/simulate", json={"scenario_id": scenario_id}).json()
        explicit = client.post(
            "/api/simulate", json={"scenario_id": scenario_id, "breakup_alt_km": alt}
        ).json()
        assert implicit["economics"] == explicit["economics"]
    # A reentry plan is re-issued once the breakup is seen unless the request says otherwise
    w = client.post("/api/simulate", json={"scenario_id": "iberian_reentry"}).json()["reentry_window"]
    assert w["replan_min"] is not None


def test_starship_flight7_replay_starts_from_the_telemetry_and_lands_on_the_caicos() -> None:
    """The replay's breakup state is Flight 7's telemetry at loss of signal (T+8:26: 146 km,
    21,317 km/h, near the top of the climb) coasted to the flight termination at T+11:23,
    and its debris comes down where Flight 7's was found."""
    import math

    from app.physics import effective_gravity

    s = SCENARIOS["starship_flight7"].summary
    alt, vz, vh, dt = 146_000.0, 0.0, 21317.0 / 3.6, 0.01
    for _ in range(int(177 / dt)):
        vz -= float(effective_gravity(vh * vh, alt)) * dt
        alt += vz * dt
    assert abs(alt / 1000.0 - s.default_breakup_alt_km) < 0.5
    assert abs(vz - s.initial_vz_ms) < 10.0
    assert abs(vh - s.initial_speed_ms) < 1.0

    req = {"scenario_id": "starship_flight7", "engine": "surrogate", "breakup_alt_km": s.default_breakup_alt_km}
    body = client.post("/api/simulate", json=req).json()
    # 5.9 km/s is far outside the surrogate's launch training range: Monte Carlo, saying why
    metrics = body["engine_metrics"]
    assert metrics["engine_used"] == "monte_carlo"
    assert "outside the surrogate's training range" in metrics["engine_note"]
    assert metrics["wind_source"] == "gfs-archive-2025-01-16T22:48Z"
    # Debris comes down on Providenciales and South Caicos, where it was found
    impacts = body["debris_footprint"]["impacts"]
    for lat, lon in [(21.78, -72.27), (21.52, -71.52)]:
        kx = 111.2 * math.cos(math.radians(lat))
        nearest = min(math.hypot((p[0] - lon) * kx, (p[1] - lat) * 111.2) for p in impacts)
        assert nearest < 15.0
    # The plan protects every flight, and holds up on an independent run
    assert body["economics"]["risk_compliant"]
    check = client.post("/api/safety-check", json=req).json()
    plans = {p["plan"]: p for p in check["plans"]}
    assert plans["dynamic"]["flights_over_target"] == 0
    assert plans["dynamic"]["flights_within_separation"] == 0
    assert check["contained_pct"] >= 99.0


def test_volume_hours_cover_the_same_hour_as_the_static_closure() -> None:
    # The slices run 0..60; the T+60 one is after the hour and must not add a 31st slot
    body = client.post("/api/simulate", json={"scenario_id": "caribbean_breakup", "engine": "surrogate"}).json()
    slices = body["hazard_slices"]
    assert any(s["time_min"] == 60 for s in slices), "the scenario should still route round T+60"
    econ = body["economics"]
    in_hour = sum(
        s["area_km2"] * ((s["upper_m"] - s["lower_m"]) / 1000.0) * (2.0 / 60.0)
        for s in slices
        if s["time_min"] < 60
    )
    assert abs(econ["volume_hours_daos"] - in_hour) < 0.1
    expected_pct = 100.0 * (1.0 - in_hour / econ["volume_hours_static"])
    assert abs(econ["volume_hours_saved_pct"] - expected_pct) < 0.1
    # And the NOTAM's GeoJSON has no zero-length volume at the end of the hour
    notam = client.post("/api/notam", json={"scenario_id": "caribbean_breakup", "engine": "surrogate"}).json()
    for feat in notam["aixm_geojson"]["features"]:
        props = feat["properties"]
        if "valid_from_min" in props:
            assert props["valid_to_min"] > props["valid_from_min"]


def test_starship_flight8_replay_breaks_up_past_apogee_and_lands_in_the_southern_bahamas() -> None:
    """The replay's breakup state is Flight 8's last telemetry (T+9:30: 133 km, 20,378 km/h,
    falling from a 146 km apogee) coasted to the flight termination at T+9:35, and its debris
    comes down by Ragged Island, where Flight 8's was recovered."""
    import math

    from app.physics import effective_gravity

    s = SCENARIOS["starship_flight8"].summary
    # The fall from apogee whose speed at 133 km is the telemetry's
    lo, hi = 5000.0, 5700.0
    for _ in range(30):
        vh0 = 0.5 * (lo + hi)
        alt, vz, dt = 146_000.0, 0.0, 0.01
        while alt > 133_000.0:
            vz -= float(effective_gravity(vh0 * vh0, alt)) * dt
            alt += vz * dt
        lo, hi = (vh0, hi) if math.hypot(vh0, vz) < 20378.0 / 3.6 else (lo, vh0)
    for _ in range(int(5.0 / dt)):
        vz -= float(effective_gravity(vh0 * vh0, alt)) * dt
        alt += vz * dt
    assert abs(alt / 1000.0 - s.default_breakup_alt_km) < 0.3
    assert abs(vz - s.initial_vz_ms) < 5.0
    assert abs(vh0 - s.initial_speed_ms) < 2.0

    req = {"scenario_id": "starship_flight8", "engine": "monte_carlo", "breakup_alt_km": s.default_breakup_alt_km}
    body = client.post("/api/simulate", json=req).json()
    metrics = body["engine_metrics"]
    assert metrics["wind_source"] == "gfs-archive-2025-03-06T23:44Z"
    # Suborbital: the launch margins, with the coverage measured on this replay, not theirs
    measured = json.loads(MC_MARGIN_PATH.read_text())["suborbital_replays"]["starship_flight8"]
    assert metrics["conformal_coverage_pct"] == measured["slot_coverage_pct"] < 95.0
    # Debris comes down in the southern Bahamas, within tens of km of Ragged Island
    impacts = body["debris_footprint"]["impacts"]
    lat, lon = 22.19, -75.73
    kx = 111.2 * math.cos(math.radians(lat))
    assert min(math.hypot((p[0] - lon) * kx, (p[1] - lat) * 111.2) for p in impacts) < 40.0
    # Known limit (README section 8): broken up this high, a fresh run puts a few fragments
    # where the plan's run had none, so the 4D plan fails the independent check; the static
    # closure holds
    check = client.post("/api/safety-check", json=req).json()
    plans = {p["plan"]: p for p in check["plans"]}
    assert plans["static"]["flights_over_target"] == 0
    assert not check["passed"]


def test_launch_breakups_release_the_six_engines_whole_and_they_fly_furthest() -> None:
    """The NASA model's fragments plus a Starship-class upper stage's six Raptor engines,
    whole: dense (~430 kg/m2), so they come down first and furthest along the track."""
    import math

    from app.physics import ENGINE_MASS_KG, LAUNCH_ENGINES

    scen = SCENARIOS["caribbean_breakup"]
    phys = run_monte_carlo_dispersion(scen, scen.cached_wind, breakup_alt_km=68.0)
    first, last = phys.frames[0], phys.frames[-1]
    n = first.mass_kg.size
    engines = np.arange(n - LAUNCH_ENGINES, n)
    assert np.all(first.mass_kg[engines] == ENGINE_MASS_KG)
    assert np.all(first.mass_kg[: n - LAUNCH_ENGINES] < ENGINE_MASS_KG)
    # All six are down within a few minutes
    down_by = next(f for f in phys.frames if np.all(f.alt_m[engines] <= 0.0))
    assert down_by.time_min <= 6
    # ...further along the track than 99% of the fragments that land within the hour
    hdg = math.radians(scen.summary.heading_deg)
    along = last.x_km * math.sin(hdg) + last.y_km * math.cos(hdg)
    landed = last.alt_m <= 0.0
    landed[engines] = False
    eng_along = down_by.x_km[engines] * math.sin(hdg) + down_by.y_km[engines] * math.cos(hdg)
    assert eng_along.min() > np.percentile(along[landed], 99)


def test_pins_follow_the_live_traffic_switch() -> None:
    body = {"scenario_id": "custom_global", "custom_breakup_lat": 30.0, "custom_breakup_lon": -40.0, "engine": "surrogate"}
    off = client.post("/api/simulate", json={**body, "use_live_flights": False}).json()
    assert off["engine_metrics"]["flight_source"] == "synthetic-global-corridor"


def test_a_failed_catalog_refresh_retries_soon_and_stops_claiming_live(monkeypatch) -> None:
    import httpx

    from app import space_catalog as sc

    cache = sc.SpaceCatalogCache()
    cache._source = "celestrak-live"

    class Down:
        def __init__(self, *a, **k) -> None:
            raise httpx.ConnectError("offline")

    monkeypatch.setattr(sc.httpx, "Client", Down)
    out = cache.get_catalog(force_refresh=True)
    assert out["source"] == "celestrak-cached"
    assert out["count"] > 0
    assert cache._ttl == sc.CATALOG_RETRY_SECONDS


def test_global_planes_survive_a_refresh_swapping_the_list(monkeypatch) -> None:
    from app.global_traffic import GlobalTrafficCache

    cache = GlobalTrafficCache()
    small = [["S", "X", 0.0, 0.0, 10000.0, 230.0, 90.0]] * 10

    class SwappedOnRead(list):
        # A refresh in another thread lands right after the size is read
        def __len__(self) -> int:
            cache._planes = small
            return super().__len__()

    cache._planes = SwappedOnRead([["T", "X", 0.0, 0.0, 10000.0, 230.0, 90.0]] * 5000)
    monkeypatch.setattr(cache, "refresh_if_needed", lambda force_refresh=False: None)
    out = cache.get_global_planes(limit=3500)
    assert out["returned_count"] == 3500


def test_terrain_tiles_flatten_the_sea_off_the_event_loop_and_close_their_client(monkeypatch) -> None:
    import io

    from PIL import Image
    from fastapi.testclient import TestClient

    from app import main as m

    img = Image.new("RGB", (2, 1))
    img.putpixel((0, 0), (127, 10, 10))  # under the sea
    img.putpixel((1, 0), (129, 5, 5))  # land
    buf = io.BytesIO()
    img.save(buf, format="PNG")

    class Resp:
        status_code = 200
        content = buf.getvalue()

    class Fake:
        closed = False

        async def get(self, url):
            return Resp()

        async def aclose(self):
            Fake.closed = True

    monkeypatch.setattr(m, "_TERRAIN_HTTP_CLIENT", Fake())
    m._TERRAIN_CACHE.pop((3, 1, 1), None)
    with TestClient(m.app) as c:
        r = c.get("/api/terrain/3/1/1.png")
        assert r.status_code == 200
        out = Image.open(io.BytesIO(r.content)).convert("RGB")
        assert out.getpixel((0, 0)) == (128, 0, 0)
        assert out.getpixel((1, 0)) == (129, 5, 5)
    assert Fake.closed and m._TERRAIN_HTTP_CLIENT is None
    m._TERRAIN_CACHE.pop((3, 1, 1), None)


def test_plans_and_checks_are_cached_only_when_nothing_live_goes_in(monkeypatch) -> None:
    from app import main as m

    calls = {"plan": 0, "check": 0}
    build, check = m._build_plan, m.run_safety_check

    def counted_build(req):
        calls["plan"] += 1
        return build(req)

    def counted_check(ctx, sim):
        calls["check"] += 1
        return check(ctx, sim)

    monkeypatch.setattr(m, "_build_plan", counted_build)
    monkeypatch.setattr(m, "run_safety_check", counted_check)
    body = {"scenario_id": "caribbean_breakup", "engine": "surrogate"}
    client.post("/api/simulate", json=body)
    client.post("/api/safety-check", json=body)
    client.post("/api/notam", json=body)
    # The altitude the UI sends is the scenario's default: the same plan
    client.post("/api/simulate", json={**body, "breakup_alt_km": 68.0})
    assert calls == {"plan": 1, "check": 1}
    # Anything else is another plan
    client.post("/api/simulate", json={**body, "breakup_alt_km": 70.0})
    assert calls["plan"] == 2
    # Live inputs change under the same request: never cached
    live = {"scenario_id": "custom_global", "custom_breakup_lat": 30.0, "custom_breakup_lon": -40.0, "use_live_flights": True}
    client.post("/api/simulate", json=live)
    client.post("/api/simulate", json=live)
    assert calls["plan"] == 4


def test_notam_text_is_icao_shaped_ascii_and_the_geojson_is_rfc7946() -> None:
    import re

    n = client.post("/api/notam", json={"scenario_id": "cape_canaveral_abort"}).json()
    text = n["notam_text"]
    assert text.isascii()
    lines = text.split("\n")
    assert re.fullmatch(r"Q\) KZMA/QRTCA/IV/BO/W/000/450/\d{4}[NS]\d{5}[EW]\d{3}", lines[0])
    assert lines[1] == "A) KZMA KZJX"
    assert not any(l.startswith("D)") for l in lines)
    assert "AT 62 KM" in text  # the scenario's own altitude, also returned with the plan
    assert "FL360-FL450" in text
    assert "crs" not in n["aixm_geojson"]
    sim = client.post("/api/simulate", json={"scenario_id": "cape_canaveral_abort"}).json()
    assert sim["breakup_alt_km"] == 62.0
    # The band labels keep their en dash everywhere else (the UI splits on it)
    assert any("–" in b["band_label"] for b in sim["band_reopen_schedule"])


def test_a_band_hold_is_part_of_the_plan() -> None:
    # Flight 7's top band reopens well inside the hour; held 10 min, the plan keeps its last
    # volumes closed (no fragments, Pc 0), routes traffic round them and the headline falls
    body = {"scenario_id": "starship_flight7"}
    base = client.post("/api/simulate", json=body).json()
    reopen = {b["band_id"]: b["reopen_min"] for b in base["band_reopen_schedule"]}
    assert reopen["FL360_450"] <= 48
    held = client.post("/api/simulate", json={**body, "band_hold_extra_min": {"FL360_450": 10}}).json()
    held_reopen = {b["band_id"]: b["reopen_min"] for b in held["band_reopen_schedule"]}
    assert held_reopen["FL360_450"] == reopen["FL360_450"] + 10
    assert {k: v for k, v in held_reopen.items() if k != "FL360_450"} == {
        k: v for k, v in reopen.items() if k != "FL360_450"
    }
    extra = [s for s in held["hazard_slices"] if s["held"]]
    assert extra and all(s["band_id"] == "FL360_450" and s["active_fragments"] == 0 for s in extra)
    assert all(reopen["FL360_450"] <= s["time_min"] < held_reopen["FL360_450"] for s in extra)
    assert held["economics"]["volume_hours_saved_pct"] < base["economics"]["volume_hours_saved_pct"]
    # Holding only closes more: the independent check still passes
    assert client.post("/api/safety-check", json={**body, "band_hold_extra_min": {"FL360_450": 10}}).json()["passed"]
    # The NOTAM tells a hold apart from debris: in the text and on each volume
    n = client.post("/api/notam", json={**body, "band_hold_extra_min": {"FL360_450": 10}}).json()
    assert f"T+{held_reopen['FL360_450']:02d}M INCL 10M HOLD" in n["notam_text"]
    vols = [f["properties"] for f in n["aixm_geojson"]["features"] if f["properties"].get("band_id") == "FL360_450"]
    assert sum(v["held"] for v in vols) == 5 and not any(v["held"] and v["active_fragments"] for v in vols)


def test_only_fir_list_entries_are_read_as_firs() -> None:
    from app.notam import _firs

    assert _firs("KZMA (Miami) / TJZS (San Juan) / MUFH") == ["KZMA", "TJZS", "MUFH"]
    # A tracked object's line has no FIRs in it, and a pin's neither
    assert _firs("NOMINAL FINAL PASS 40.0N 10.0W") == []
    assert _firs("GLOBAL (30.0 / -40.0)") == []


def test_a_failed_traffic_refresh_is_not_repeated_by_the_requests_that_waited(monkeypatch) -> None:
    import threading

    import httpx

    from app import global_traffic as gt

    cache = gt.GlobalTrafficCache()
    cache._planes = []
    attempts = []
    gate = threading.Event()

    class Down:
        def __init__(self, *a, **k) -> None:
            attempts.append(1)
            gate.wait(2.0)  # the others queue on the lock meanwhile
            raise httpx.ConnectError("offline")

    monkeypatch.setattr(gt.httpx, "Client", Down)
    threads = [threading.Thread(target=cache.refresh_if_needed) for _ in range(4)]
    for t in threads:
        t.start()
    gate.set()
    for t in threads:
        t.join()
    assert len(attempts) == 1


def test_pin_wind_offline_is_labelled_a_fallback_and_the_cache_stays_bounded(monkeypatch) -> None:
    import httpx

    from app import scenarios as sc

    class Down:
        def __init__(self, *a, **k) -> None:
            raise httpx.ConnectError("offline")

    monkeypatch.setattr(sc.httpx, "Client", Down)
    monkeypatch.setattr(sc, "_WIND_COORD_CACHE", {})
    _, label = sc.fetch_live_wind_at_coords(12.3, 45.6)
    assert label.startswith("fallback-") and "live" not in label

    # Bounded: the oldest pins go first
    monkeypatch.setattr(sc, "_WIND_COORD_CACHE_MAX", 3)
    payload = {"hourly": {}}
    for lvl, _ in sc.PRESSURE_ALTITUDES_M:
        payload["hourly"][f"wind_speed_{lvl}"] = [10.0]
        payload["hourly"][f"wind_direction_{lvl}"] = [270.0]

    class Up:
        def __init__(self, *a, **k) -> None:
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a) -> None:
            pass

        def get(self, url):
            class R:
                def raise_for_status(self) -> None:
                    pass

                def json(self):
                    return payload

            return R()

    monkeypatch.setattr(sc.httpx, "Client", Up)
    for i in range(5):
        assert sc.fetch_live_wind_at_coords(10.0 + i, 20.0)[1] == "open-meteo-live"
    assert list(sc._WIND_COORD_CACHE) == [(12.0, 20.0), (13.0, 20.0), (14.0, 20.0)]
