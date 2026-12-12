"""Fetch the archived upper winds each built-in scenario runs on.

Each scenario is set on a real date: the time of an event that put debris near that
airspace. Its winds are NOAA's GFS 0.25 deg forecast for that time and place, as archived
by Open-Meteo's Historical Forecast API (the first hours of each GFS run, stitched
together), at the ten pressure levels the live feed uses, surface to 10 hPa (~31 km).
Each level is placed at its own geopotential height that hour, not a standard-atmosphere
height, and the two hours either side of the event are interpolated in wind components.

Writes backend/data/scenario_winds.json, which app/scenarios.py loads at startup, so the
app runs offline.

Run: backend/.venv/bin/python backend/scripts/fetch_scenario_winds.py  (a few seconds)
"""

from __future__ import annotations

import json
import math
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

# Not imported from app.scenarios, which needs this script's output to load
SCENARIO_WINDS_PATH = Path(__file__).resolve().parents[1] / "data" / "scenario_winds.json"
LEVELS = ["1000hPa", "850hPa", "700hPa", "500hPa", "300hPa", "250hPa", "200hPa", "100hPa", "50hPa", "10hPa"]
API = "https://historical-forecast-api.open-meteo.com/v1/forecast"
MODEL = "gfs_global"

# scenario_id -> (lat, lon, event time UTC, the event)
EVENTS: dict[str, tuple[float, float, str, str]] = {
    "caribbean_breakup": (
        22.45,
        -73.80,
        "2025-01-16T22:45",
        "Starship Flight 7: liftoff 22:37 UTC, telemetry lost at T+8:27, debris over the Turks and Caicos",
    ),
    "starship_flight7": (
        22.015,
        -73.742,
        "2025-01-16T22:48",
        "Starship Flight 7: flight termination at T+11:23, 177 s after telemetry was lost at 146 km and 21,317 km/h",
    ),
    "starship_flight8": (
        22.20,
        -75.70,
        "2025-03-06T23:44",
        "Starship Flight 8: flight termination at T+9:35 (23:40:06 UTC) at ~131 km; debris reached the "
        "airspace over the southern Bahamas minutes later and was recovered near Ragged Island",
    ),
    "iberian_reentry": (
        40.65,
        -3.20,
        "2022-11-04T09:00",
        "Long March 5B core stage pass: Spain restricted airspace over Catalonia and three other regions 08:38-09:18 UTC",
    ),
    "cape_canaveral_abort": (
        28.50,
        -79.85,
        "2025-03-06T23:42",
        "Starship Flight 8: ground stop at Miami from 23:42 UTC (6:42 pm EST), Fort Lauderdale from 23:46",
    ),
}


def _fetch(lat: float, lon: float, day: str) -> dict:
    hourly = ",".join(
        f"{var}_{lvl}"
        for lvl in LEVELS
        for var in ("wind_speed", "wind_direction", "geopotential_height")
    )
    params = {
        "latitude": lat,
        "longitude": lon,
        "start_date": day,
        "end_date": day,
        "hourly": hourly,
        "models": MODEL,
        "wind_speed_unit": "ms",
        "timezone": "UTC",
    }
    with httpx.Client(timeout=40.0, headers={"User-Agent": "4d-daos"}) as client:
        resp = client.get(API, params=params)
        resp.raise_for_status()
        return resp.json()


def _uv(speed: float, dir_from: float) -> tuple[float, float]:
    rad = math.radians(dir_from)
    return -speed * math.sin(rad), -speed * math.cos(rad)


def _profile(payload: dict, when: datetime) -> list[list]:
    hourly = payload["hourly"]
    times = [datetime.fromisoformat(t).replace(tzinfo=timezone.utc) for t in hourly["time"]]
    h0 = when.replace(minute=0, second=0, microsecond=0)
    h1 = min(h0 + timedelta(hours=1), times[-1])
    i0, i1 = times.index(h0), times.index(h1)
    w = 0.0 if i1 == i0 else (when - h0).total_seconds() / 3600.0
    layers = []
    for lvl in LEVELS:
        spd = hourly[f"wind_speed_{lvl}"]
        wdir = hourly[f"wind_direction_{lvl}"]
        z = hourly[f"geopotential_height_{lvl}"]
        if None in (spd[i0], spd[i1], wdir[i0], wdir[i1], z[i0], z[i1]):
            raise RuntimeError(f"{lvl} missing at {when:%Y-%m-%dT%H:%M}Z")
        u0, v0 = _uv(spd[i0], wdir[i0])
        u1, v1 = _uv(spd[i1], wdir[i1])
        u, v = u0 + w * (u1 - u0), v0 + w * (v1 - v0)
        speed = math.hypot(u, v)
        dir_from = math.degrees(math.atan2(-u, -v)) % 360.0
        alt = z[i0] + w * (z[i1] - z[i0])
        layers.append([lvl, round(alt, 1), round(speed, 2), round(dir_from, 1)])
    return layers


def main() -> None:
    out: dict = {
        "source": "NOAA GFS 0.25 deg, archived by the Open-Meteo Historical Forecast API",
        "api": API,
        "model": MODEL,
        "fetched_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
        "scenarios": {},
    }
    for sid, (lat, lon, time_utc, event) in EVENTS.items():
        when = datetime.fromisoformat(time_utc).replace(tzinfo=timezone.utc)
        payload = _fetch(lat, lon, when.strftime("%Y-%m-%d"))
        layers = _profile(payload, when)
        out["scenarios"][sid] = {
            "event": event,
            "time_utc": f"{time_utc}Z",
            "lat": lat,
            "lon": lon,
            "grid_lat": round(payload["latitude"], 4),
            "grid_lon": round(payload["longitude"], 4),
            "label": f"gfs-archive-{time_utc}Z",
            "layers": layers,
        }
        peak = max(layers, key=lambda r: r[2])
        print(f"{sid}: {time_utc}Z, peak {peak[2]:.1f} m/s from {peak[3]:.0f} deg at {peak[1]:.0f} m ({peak[0]})")
    text = json.dumps(out, indent=1)
    # One line per level
    text = re.sub(r"\[\s+(\"\w+\"),\s+([-\d.]+),\s+([-\d.]+),\s+([-\d.]+)\s+\]", r"[\1, \2, \3, \4]", text)
    SCENARIO_WINDS_PATH.write_text(text + "\n")
    print(f"Wrote {SCENARIO_WINDS_PATH}")


if __name__ == "__main__":
    main()
