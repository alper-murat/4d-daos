from __future__ import annotations

import math
from dataclasses import replace
from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient

import app.main as main_module
from app.main import app
from app.reentry_watch import (
    REENTRY_ALT_KM,
    SNAPSHOT_PATH,
    Elements,
    ReentryWatch,
    _read_feed_file,
    _records_to_elements,
    assess,
    integrate_decay,
    window_track,
)
from app.scenarios import REENTRY_WINDOW_FRACTION

client = TestClient(app)

SKYKRAFT = 55041  # sun-synchronous, ~227 km perigee in the snapshot, nominal pass at 34 S
OBJECT_A = 60745  # nominal pass at 74 S, past the planner's latitude limit


def _snapshot() -> tuple[list[dict], datetime]:
    loaded = _read_feed_file(SNAPSHOT_PATH)
    assert loaded is not None, "bundled snapshot missing"
    return loaded


def _snapshot_watch() -> tuple[ReentryWatch, datetime]:
    """The watchlist as it stood when the bundled snapshot was taken (no network, no clock)."""
    records, fetched = _snapshot()
    watch = ReentryWatch()
    watch.load_records(records, "bundled-snapshot", fetched, fetched)
    return watch, fetched


def _elements(norad_id: int) -> Elements:
    records, _ = _snapshot()
    return next(e for e in _records_to_elements(records) if e.norad_id == norad_id)


def _gc_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2, dl = math.radians(lat1), math.radians(lat2), math.radians(lon2 - lon1)
    c = math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(dl)
    return 6371.0 * math.acos(max(-1.0, min(1.0, c)))


def test_tle_is_read_into_the_orbit_it_describes() -> None:
    el = _elements(SKYKRAFT)
    assert el.name == "SKYKRAFT-1"
    assert 220.0 < el.perigee_km < 235.0 and el.apogee_km < 240.0
    assert el.inclination_deg == pytest.approx(97.3, abs=0.1)
    assert el.epoch.year == 2026 and el.epoch.month == 12
    # Coming down a few km a day at this height
    assert 3.0 < el.decay_km_per_day < 9.0


def test_twice_the_decay_rate_halves_the_time_left_and_the_window_is_a_fifth_of_it() -> None:
    el = _elements(SKYKRAFT)
    now = el.epoch
    base = assess(el, now)
    fast = assess(replace(el, ndot2_rev_day2=2.0 * el.ndot2_rev_day2), now)
    assert base is not None and fast is not None
    assert base.track.h_km[-1] == pytest.approx(REENTRY_ALT_KM)
    # The observed rate sets the drag at every height, so the time left scales with 1/rate
    assert fast.track.reentry_s / base.track.reentry_s == pytest.approx(0.5, abs=0.01)
    assert base.half_window_s == pytest.approx(REENTRY_WINDOW_FRACTION * base.track.reentry_s)
    assert base.reentry_utc == el.epoch + timedelta(seconds=base.track.reentry_s)


def test_ground_track_stays_in_the_inclination_band_and_heading_follows_the_orbit() -> None:
    watch, _ = _snapshot_watch()
    entry = watch.get(SKYKRAFT)
    assert entry is not None
    inc = entry.elements.inclination_deg
    max_lat = 180.0 - inc if inc > 90.0 else inc
    points = window_track(entry)
    assert points[0][2] == pytest.approx(-entry.half_window_s / 60.0, abs=1.0)
    assert points[-1][2] == pytest.approx(entry.half_window_s / 60.0, abs=1.0)
    assert all(abs(lat) <= max_lat + 0.1 for _, lat, _ in points)
    # A minute apart: about 460 km of ground track
    for (lon1, lat1, _), (lon2, lat2, _) in zip(points[:200], points[1:201]):
        assert 380.0 < _gc_km(lat1, lon1, lat2, lon2) < 520.0
    # Heading at the nominal point is the orbit's azimuth there (Earth's spin moves it a few deg)
    s = math.cos(math.radians(inc)) / math.cos(math.radians(entry.nominal_lat))
    az = math.degrees(math.asin(max(-1.0, min(1.0, s)))) % 360.0
    diffs = [abs((entry.heading_deg - a + 180.0) % 360.0 - 180.0) for a in (az, (180.0 - az) % 360.0)]
    assert min(diffs) < 6.0


def test_eccentric_stale_and_steady_orbits_are_not_listed() -> None:
    el = _elements(SKYKRAFT)
    assert assess(replace(el, eccentricity=0.05), el.epoch) is None
    assert assess(el, el.epoch + timedelta(days=40)) is None
    assert assess(replace(el, ndot2_rev_day2=0.0), el.epoch) is None
    assert integrate_decay(replace(el, ndot2_rev_day2=-1e-4), 86400.0) is None


def test_watchlist_lists_what_comes_down_soonest_then_what_is_probably_down() -> None:
    watch, fetched = _snapshot_watch()
    snap = watch.snapshot(now=fetched)
    entries = snap["entries"]
    assert snap["source"] == "bundled-snapshot" and snap["screened_count"] > 100
    upcoming = [e for e in entries if e["status"] != "likely_down"]
    down = [e for e in entries if e["status"] == "likely_down"]
    assert len(upcoming) >= 5 and down
    # Upcoming first, soonest first; then the ones already down, most recent first
    assert entries[: len(upcoming)] == upcoming
    hours = [e["hours_to_reentry"] for e in upcoming]
    assert hours == sorted(hours) and all(h > -e["window_half_h"] for h, e in zip(hours, upcoming))
    assert all(e["hours_to_reentry"] + e["window_half_h"] < 0 for e in down)
    by_id = {e["norad_id"]: e for e in entries}
    assert by_id[OBJECT_A]["plannable"] is False
    assert by_id[SKYKRAFT]["plannable"] is True


def test_a_tracked_object_final_pass_is_planned_where_and_when_it_comes_down(monkeypatch) -> None:
    watch, _ = _snapshot_watch()
    monkeypatch.setattr(main_module, "reentry_watch", watch)
    entry = watch.get(SKYKRAFT)
    assert entry is not None
    req = {
        "scenario_id": "tracked_reentry",
        "tracked_norad_id": SKYKRAFT,
        "engine": "monte_carlo",
        "breakup_alt_km": 78.0,
        "reentry_lead_min": 15,
    }
    res = client.post("/api/simulate", json=req)
    assert res.status_code == 200, res.text
    sim = res.json()
    sc = sim["scenario"]
    assert sc["scenario_id"] == "tracked_reentry" and sc["event_type"] == "reentry"
    assert sc["name"].startswith("SKYKRAFT-1")
    assert sc["breakup_lat"] == pytest.approx(entry.nominal_lat, abs=1e-3)
    assert sc["breakup_lon"] == pytest.approx(entry.nominal_lon, abs=1e-3)
    assert sc["heading_deg"] == pytest.approx(entry.heading_deg, abs=0.1)
    rw = sim["reentry_window"]
    t0 = datetime.fromisoformat(rw["opens_utc"])
    assert t0 == entry.reentry_utc - timedelta(minutes=rw["nominal_min"])
    assert len(sim["flights"]) > 0
    assert sim["economics"]["volume_hours_saved_pct"] > 60.0

    notam = client.post("/api/notam", json=req)
    assert notam.status_code == 200, notam.text
    assert f"B) {t0.strftime('%y%m%d%H%M')}" in notam.json()["notam_text"]

    track = client.get(f"/api/reentry/watchlist/{SKYKRAFT}/track").json()
    assert track["nominal_lonlat"] == pytest.approx([entry.nominal_lon, entry.nominal_lat], abs=1e-3)
    assert track["points"][0][2] < 0 < track["points"][-1][2]

    too_far_south = client.post("/api/simulate", json={**req, "tracked_norad_id": OBJECT_A})
    assert too_far_south.status_code == 400 and "70 deg" in too_far_south.json()["detail"]
    unknown = client.post("/api/simulate", json={**req, "tracked_norad_id": 1})
    assert unknown.status_code == 400
    assert client.get("/api/reentry/watchlist/1/track").status_code == 404
