from __future__ import annotations

import math
from datetime import datetime, timezone

import numpy as np
import pytest
from fastapi.testclient import TestClient

import app.main as main_module
from app.main import app
from app.orbital_breakup import (
    BREAKUP_LON_DEG,
    DOWN_PERIGEE_KM,
    EARTH_RADIUS_KM,
    EVENTS,
    FRAGMENT_ID_BASE,
    LC_MAX_M,
    LC_MIN_M,
    BreakupService,
    simulate_breakup,
)

client = TestClient(app)

# A fixed hour, so every run here is the same cloud
EPOCH = datetime(2026, 12, 12, 14, 0, tzinfo=timezone.utc)


def test_fragment_counts_sizes_and_kicks_follow_the_breakup_model() -> None:
    asat = simulate_breakup("asat", 480.0, EPOCH)
    ev = EVENTS["asat"]
    expected = round(0.1 * (ev.parent_mass_kg + ev.projectile_mass_kg) ** 0.75 * LC_MIN_M**-1.71)
    assert len(asat.lc) + asat.escaped == expected
    explosion = simulate_breakup("explosion", 800.0, EPOCH)
    assert len(explosion.lc) + explosion.escaped == round(6.0 * LC_MIN_M**-1.6)

    for cloud in (asat, explosion):
        assert cloud.lc.min() >= LC_MIN_M and cloud.lc.max() <= LC_MAX_M
        # Power law: about 1 in 10^1.6..1.71 fragments is ten times the minimum size
        big = (cloud.lc >= 10 * LC_MIN_M).mean()
        assert 0.005 < big < 0.06
        assert cloud.dv.max() <= 2500.0
    # A hypervelocity collision kicks fragments far harder than a propellant explosion
    assert np.median(asat.dv) > 2 * np.median(explosion.dv)


def test_every_fragment_starts_at_the_breakup_point() -> None:
    cloud = simulate_breakup("collision", 790.0, EPOCH)
    for j in range(0, len(cloud.lc), 97):
        lat, lon, alt = cloud.point(j, 0.0)
        assert lat == pytest.approx(cloud.breakup_lat, abs=1e-3)
        assert lon == pytest.approx(BREAKUP_LON_DEG, abs=1e-3)
        assert alt == pytest.approx(790.0, abs=0.5)


def test_the_cloud_only_shrinks_and_lower_breakups_come_down_sooner() -> None:
    service = BreakupService()
    low = service.run("asat", 400.0, EPOCH)
    high = service.run("asat", 800.0, EPOCH)
    for payload in (low, high):
        counts = [n for _, n in payload["in_orbit"]]
        assert counts[0] == payload["fragment_count"]
        assert all(b <= a for a, b in zip(counts, counts[1:]))
        assert payload["down_within_day"] <= payload["down_within_month"] <= payload["down_within_year"]
        times = [r["hours_after_breakup"] for r in payload["first_reentries"]]
        assert times == sorted(times)
    share = lambda p: p["down_within_year"] / p["fragment_count"]  # noqa: E731
    assert share(low) > share(high) + 0.2


def test_a_fragment_is_planned_where_it_comes_down_and_its_forecast_lead_is_capped(monkeypatch) -> None:
    service = BreakupService()
    payload = service.run("asat", 480.0, EPOCH)
    monkeypatch.setattr(main_module, "breakup_service", service)
    first = next(r for r in payload["first_reentries"] if r["plannable"])
    # Kicked straight down: in the atmosphere minutes after the breakup, at the 120 km line
    assert first["hours_after_breakup"] * 60 < 15
    entry = service.get(first["id"])
    assert entry is not None
    j = first["id"] - FRAGMENT_ID_BASE
    t_s = (entry.reentry_utc - EPOCH).total_seconds()
    _, _, alt = entry.track.cloud.point(j, t_s)  # type: ignore[attr-defined]
    assert alt == pytest.approx(DOWN_PERIGEE_KM, abs=1.0)

    req = {
        "scenario_id": "tracked_reentry",
        "tracked_norad_id": first["id"],
        "engine": "monte_carlo",
        "breakup_alt_km": 78.0,
        "reentry_lead_min": 15,
    }
    res = client.post("/api/simulate", json=req)
    assert res.status_code == 200, res.text
    sim = res.json()
    sc = sim["scenario"]
    assert sc["name"].startswith(first["name"])
    assert sc["breakup_lat"] == pytest.approx(first["nominal_lat"], abs=1e-3)
    assert sc["breakup_lon"] == pytest.approx(first["nominal_lon"], abs=1e-3)
    rw = sim["reentry_window"]
    # It can't be forecast before the breakup that made it
    assert rw["lead_min"] == pytest.approx(first["hours_after_breakup"] * 60, abs=0.05)
    assert datetime.fromisoformat(rw["opens_utc"]) >= EPOCH
    assert len(sim["flights"]) > 0

    track = client.get(f"/api/reentry/watchlist/{first['id']}/track")
    assert track.status_code == 200
    assert track.json()["nominal_lonlat"] == pytest.approx([first["nominal_lon"], first["nominal_lat"]], abs=1e-3)


def test_fragment_orbits_and_periods_are_consistent() -> None:
    payload = BreakupService().run("explosion", 800.0, EPOCH)
    frag = payload["fragments"][0]
    assert len(frag["a_km"]) == len(frag["e"]) == len(payload["key_times_h"])
    a0, e0 = frag["a_km"][0], frag["e"][0]
    # The breakup point is on every fragment's orbit, between its perigee and apogee
    r = EARTH_RADIUS_KM + 800.0
    assert a0 * (1 - e0) - 1e-3 <= r <= a0 * (1 + e0) + 1e-3
    lo, hi = payload["perigee_range_km"][1], payload["apogee_range_km"][0]
    assert lo <= 800.5 and hi >= 799.5
    assert math.isfinite(payload["median_dv_ms"])


def test_breakup_endpoint_checks_its_inputs() -> None:
    assert client.get("/api/orbital-breakup", params={"event": "meteor"}).status_code == 400
    assert client.get("/api/orbital-breakup", params={"alt_km": 150}).status_code == 422
    res = client.get("/api/orbital-breakup", params={"event": "explosion", "alt_km": 800})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["event"] == "explosion" and body["fragment_count"] == len(body["fragments"])
