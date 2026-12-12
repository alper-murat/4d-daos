from __future__ import annotations

import math
from datetime import datetime, timedelta

import numpy as np
import pytest
from fastapi.testclient import TestClient
from scipy.integrate import solve_ivp
from sgp4.api import Satrec, jday

import app.conjunctions as conj
from app.conjunctions import (
    DV_GRID_MS,
    MIN_REL_SPEED_KMS,
    PC_ACT,
    PC_WATCH,
    REPORT_KM,
    ConjunctionService,
    burn_shift_km_per_ms,
    collision_probability,
    rtn_basis,
)
from app.main import app
from app.reentry_watch import SNAPSHOT_PATH, _read_feed_file

client = TestClient(app)
MU = 398600.4418


def _snapshot():
    loaded = _read_feed_file(SNAPSHOT_PATH)
    assert loaded is not None, "bundled snapshot missing"
    return loaded


def test_probability_matches_the_closed_form_and_ignores_the_frame() -> None:
    # Centred on an isotropic Gaussian, the disc holds 1 - exp(-R^2 / 2 sigma^2)
    sigma, radius = 0.5, 0.02
    pc = collision_probability(np.array([0.0, 0.0]), np.eye(2) * sigma**2, radius)
    assert pc == pytest.approx(1.0 - math.exp(-(radius**2) / (2 * sigma**2)), rel=1e-6)
    # Rotating miss and covariance together changes nothing
    cov = np.array([[1.2, 0.3], [0.3, 0.2]])
    miss = np.array([0.4, -0.1])
    th = 0.7
    rot = np.array([[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]])
    a = collision_probability(miss, cov, 0.01)
    b = collision_probability(rot @ miss, rot @ cov @ rot.T, 0.01)
    assert b == pytest.approx(a, rel=1e-9)
    # Further away is less likely, and far tails stay positive
    far = collision_probability(np.array([[0.4, 0.0], [2.0, 0.0], [6.0, 0.0]]), cov, 0.01)
    assert far[0] > far[1] > far[2] > 0.0


@pytest.mark.parametrize("orbits", [0.5, 1.5])
def test_burn_shift_matches_a_numerical_orbit(orbits: float) -> None:
    # Circular 550 km orbit; burn 0.1 m/s along-track and propagate both orbits by two-body
    r0 = np.array([6378.137 + 550.0, 0.0, 0.0])
    v0 = np.array([0.0, math.sqrt(MU / r0[0]) * math.cos(0.9), math.sqrt(MU / r0[0]) * math.sin(0.9)])
    period = 2 * math.pi * math.sqrt(r0[0] ** 3 / MU)
    lead = orbits * period

    def two_body(_t, y):
        r = y[:3]
        return np.concatenate([y[3:], -MU * r / np.linalg.norm(r) ** 3])

    def fly(v):
        sol = solve_ivp(two_body, (0, lead), np.concatenate([r0, v]), rtol=1e-11, atol=1e-9)
        return sol.y[:3, -1], sol.y[3:, -1]

    r_nom, v_nom = fly(v0)
    r_burn, _ = fly(v0 + 1e-4 * v0 / np.linalg.norm(v0))
    actual = r_burn - r_nom
    predicted = 0.1 * burn_shift_km_per_ms(r_nom, v_nom, lead)
    basis = rtn_basis(r_nom, v_nom)
    # Radial and along-track agree to a few metres out of hundreds
    assert np.allclose(basis @ actual, basis @ predicted, atol=0.01)
    assert np.linalg.norm(actual) > 0.1


def test_screened_approaches_are_real_minima_of_the_sgp4_distance() -> None:
    records, fetched = _snapshot()
    payload = ConjunctionService().run(now=fetched, records=records, source="bundled-snapshot", fetched=fetched)
    assert payload["screened_count"] > 200
    found = payload["conjunctions"]
    assert len(found) >= 5
    sats = {}
    for rec in records:
        sat = Satrec.twoline2rv(rec["tle1"], rec["tle2"])
        sats.setdefault(sat.satnum, sat)  # the screening keeps an object's first elements too

    def distance(c, dt_s: float) -> float:
        when = datetime.fromisoformat(c["tca_utc"]) + timedelta(seconds=dt_s)
        jd, fr = jday(when.year, when.month, when.day, when.hour, when.minute, when.second + when.microsecond * 1e-6)
        _, ra, _ = sats[c["primary"]["norad_id"]].sgp4(jd, fr)
        _, rb, _ = sats[c["secondary"]["norad_id"]].sgp4(jd, fr)
        return float(np.linalg.norm(np.subtract(ra, rb)))

    for c in found:
        assert c["miss_km"] <= REPORT_KM and c["rel_speed_kms"] >= MIN_REL_SPEED_KMS
        assert distance(c, 0.0) == pytest.approx(c["miss_km"], abs=1e-3)
        assert distance(c, -1.0) > c["miss_km"] and distance(c, 1.0) > c["miss_km"]
        assert c["status"] == ("act" if c["pc"] >= PC_ACT else "watch" if c["pc"] >= PC_WATCH else "low")
    pcs = [c["pc"] for c in found]
    assert pcs == sorted(pcs, reverse=True)


def test_a_burn_lowers_the_chance_and_the_breakup_adds_approaches() -> None:
    records, fetched = _snapshot()
    service = ConjunctionService()
    plain = service.run(now=fetched, records=records, source="bundled-snapshot", fetched=fetched)
    with_cloud = service.run("asat", 480.0, now=fetched, records=records, source="bundled-snapshot", fetched=fetched)
    assert with_cloud["fragment_count"] > 1000
    assert with_cloud["encounter_count"] > plain["encounter_count"]
    assert any(c["secondary"]["kind"] == "fragment" for c in with_cloud["conjunctions"])

    top = with_cloud["conjunctions"][0]
    zero = int(np.argmin(np.abs(DV_GRID_MS)))
    for burn in top["burns"]:
        assert len(burn["pc"]) == len(burn["miss_km"]) == len(DV_GRID_MS)
        assert burn["pc"][zero] == pytest.approx(top["pc"], rel=1e-3)
        assert burn["miss_km"][zero] == pytest.approx(math.hypot(*top["encounter"]["miss"]), abs=1e-3)
    usable = [b for b in top["burns"] if b["available"]]
    assert usable
    # A full metre per second either way takes it well below the watch line
    best = usable[0]
    assert min(best["pc"][0], best["pc"][-1]) < min(PC_WATCH, top["pc"] / 100)
    assert max(best["miss_km"][0], best["miss_km"][-1]) > 3 * top["miss_km"]


def test_conjunction_endpoint(monkeypatch) -> None:
    records, fetched = _snapshot()

    class Feed:
        def feed(self):
            return records, "bundled-snapshot", fetched

    monkeypatch.setattr(conj, "reentry_watch", Feed())
    monkeypatch.setattr(conj, "conjunction_service", ConjunctionService())
    import app.main as main_module

    monkeypatch.setattr(main_module, "conjunction_service", conj.conjunction_service)
    res = client.get("/api/conjunctions")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["source"] == "bundled-snapshot" and body["breakup"] is None
    assert len(body["dv_grid_ms"]) == len(DV_GRID_MS)
    for c in body["conjunctions"]:
        assert len(c["track_primary"]) > 30 and len(c["track_secondary"]) > 30
    assert client.get("/api/conjunctions", params={"breakup_event": "meteor"}).status_code == 400
    assert client.get("/api/conjunctions", params={"breakup_event": "asat", "breakup_alt_km": 100}).status_code == 422
