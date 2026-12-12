"""Reentry watchlist: tracked objects in decaying orbits, from public two-line elements.

Elements: the SatNOGS DB TLE feed (its elements come from Space-Track), cached on disk for
six hours, with a bundled snapshot for offline demos. SatNOGS follows satellites, so the
list is mostly small satellites at the end of their lives; rocket bodies and debris
fragments need the full catalog (Space-Track, which needs an account).

Reentry estimate: each object's observed decay rate (the first derivative of mean motion its
elements carry) is followed down through an exponential atmosphere to 80 km. The observed
rate fixes the drag on the object, so the model only supplies how density changes with
height (its scale heights), not its absolute level, which swings with solar activity. The
window is +/-20% of the time from the element epoch to reentry, the usual rule of thumb for
these predictions and the same one the planner uses for the final pass.

Ground track: circular orbit with J2 nodal regression and perigee drift, its phase advanced
with the mean motion as it rises during decay. Good for where the object passes; where on
that pass it comes down is what the window leaves open.
"""

from __future__ import annotations

import bisect
import json
import math
import os
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

from .scenarios import REENTRY_WINDOW_FRACTION

MU_KM3_S2 = 398600.4418
EARTH_RADIUS_KM = 6378.137
J2 = 1.08262668e-3

# Reentry is taken as the time the object reaches 80 km, where it breaks up
REENTRY_ALT_KM = 80.0
# Near-circular orbits only: drag on an eccentric orbit acts at perigee, which this
# circular-orbit model doesn't follow
MAX_ECCENTRICITY = 0.02
MAX_PERIGEE_KM = 450.0
HORIZON_DAYS = 30.0
# Elements older than this say too little about the orbit today
MAX_ELEMENT_AGE_DAYS = 30.0
# Objects whose window closed this recently are listed as probably down
RECENT_DAYS = 3.0
# The planner's local flat geometry and the map hold to about this latitude
MAX_PLAN_LAT_DEG = 70.0

SATNOGS_TLE_URL = "https://db.satnogs.org/api/tle/?format=json"
FEED_TTL_S = 6 * 3600.0
DATA_DIR = Path(__file__).resolve().parent.parent / "data"
CACHE_PATH = DATA_DIR / "satnogs_tle_cache.json"
SNAPSHOT_PATH = DATA_DIR / "reentry_tle_snapshot.json"

# Exponential atmosphere (Vallado, Fundamentals of Astrodynamics and Applications, table
# 8-4): base altitude km, density kg/m^3 at the base, scale height km
_ATMOSPHERE: list[tuple[float, float, float]] = [
    (60.0, 3.206e-4, 7.714),
    (70.0, 8.770e-5, 6.549),
    (80.0, 1.905e-5, 5.799),
    (90.0, 3.396e-6, 5.382),
    (100.0, 5.297e-7, 5.877),
    (110.0, 9.661e-8, 7.263),
    (120.0, 2.438e-8, 9.473),
    (130.0, 8.484e-9, 12.636),
    (140.0, 3.845e-9, 16.149),
    (150.0, 2.070e-9, 22.523),
    (180.0, 5.464e-10, 29.740),
    (200.0, 2.789e-10, 37.105),
    (250.0, 7.248e-11, 45.546),
    (300.0, 2.418e-11, 53.628),
    (350.0, 9.518e-12, 53.298),
    (400.0, 3.725e-12, 58.515),
    (450.0, 1.585e-12, 60.828),
    (500.0, 6.967e-13, 63.822),
    (600.0, 1.454e-13, 71.835),
    (700.0, 3.614e-14, 88.667),
    (800.0, 1.170e-14, 124.64),
    (900.0, 5.245e-15, 181.05),
    (1000.0, 3.019e-15, 268.00),
]
_ATMOSPHERE_BASES = [row[0] for row in _ATMOSPHERE]


def density(h_km: float) -> tuple[float, float]:
    """Density (kg/m^3) and local scale height (km) at h_km."""
    idx = max(0, bisect.bisect_right(_ATMOSPHERE_BASES, h_km) - 1)
    base, rho0, scale = _ATMOSPHERE[idx]
    return rho0 * math.exp(-(h_km - base) / scale), scale


@dataclass(frozen=True)
class Elements:
    norad_id: int
    name: str
    epoch: datetime
    inclination_deg: float
    raan_deg: float
    eccentricity: float
    argp_deg: float
    mean_anomaly_deg: float
    mean_motion_rev_day: float
    # Half the first derivative of mean motion, as a TLE carries it (rev/day^2)
    ndot2_rev_day2: float

    @property
    def semi_major_km(self) -> float:
        n = self.mean_motion_rev_day * 2.0 * math.pi / 86400.0
        return (MU_KM3_S2 / (n * n)) ** (1.0 / 3.0)

    @property
    def perigee_km(self) -> float:
        return self.semi_major_km * (1.0 - self.eccentricity) - EARTH_RADIUS_KM

    @property
    def apogee_km(self) -> float:
        return self.semi_major_km * (1.0 + self.eccentricity) - EARTH_RADIUS_KM

    @property
    def decay_km_per_day(self) -> float:
        """How fast the orbit is coming down at the epoch (km/day, positive = falling)."""
        n = self.mean_motion_rev_day
        return (2.0 / 3.0) * self.semi_major_km * (2.0 * self.ndot2_rev_day2) / n


def parse_tle(name: str, line1: str, line2: str) -> Elements:
    year = int(line1[18:20])
    year += 2000 if year < 57 else 1900
    day_of_year = float(line1[20:32])
    epoch = datetime(year, 1, 1, tzinfo=timezone.utc) + timedelta(days=day_of_year - 1.0)
    clean = name.strip()
    if clean.startswith("0 "):
        clean = clean[2:].strip()
    return Elements(
        norad_id=int(line2[2:7]),
        name=clean or f"NORAD {int(line2[2:7])}",
        epoch=epoch,
        inclination_deg=float(line2[8:16]),
        raan_deg=float(line2[17:25]),
        eccentricity=float("0." + line2[26:33].strip()),
        argp_deg=float(line2[34:42]),
        mean_anomaly_deg=float(line2[43:51]),
        mean_motion_rev_day=float(line2[52:63]),
        ndot2_rev_day2=float(line1[33:43]),
    )


def object_kind(name: str) -> str:
    upper = name.upper()
    if " DEB" in upper:
        return "debris"
    if "R/B" in upper:
        return "rocket_body"
    if upper.startswith("OBJECT "):
        return "unidentified"
    return "satellite"


@dataclass(frozen=True)
class DecayTrack:
    """The orbit followed down from the element epoch, sampled for interpolation."""

    epoch: datetime
    inclination_rad: float
    t_s: list[float]
    h_km: list[float]
    u_rad: list[float]  # argument of latitude
    raan_rad: list[float]
    # Seconds after the epoch when it reaches REENTRY_ALT_KM; None if not within the horizon
    reentry_s: float | None


def _rates(h_km: float, cos_i: float) -> tuple[float, float]:
    """Argument-of-latitude and node rates (rad/s) of a circular orbit at h_km, with J2."""
    a = EARTH_RADIUS_KM + h_km
    n = math.sqrt(MU_KM3_S2 / a**3)
    k = 0.75 * J2 * (EARTH_RADIUS_KM / a) ** 2
    # Mean anomaly rate plus perigee drift; near-circular, so u = perigee + mean anomaly
    u_dot = n * (1.0 + k * (8.0 * cos_i * cos_i - 2.0))
    raan_dot = -2.0 * k * n * cos_i
    return u_dot, raan_dot


def integrate_decay(el: Elements, horizon_s: float) -> DecayTrack | None:
    """Follow the orbit down at its observed decay rate. None if it isn't decaying."""
    n0 = el.mean_motion_rev_day * 2.0 * math.pi / 86400.0
    a0 = el.semi_major_km
    h0 = a0 - EARTH_RADIUS_KM
    n_dot = 2.0 * el.ndot2_rev_day2 * 2.0 * math.pi / 86400.0**2
    if n_dot <= 0.0 or h0 <= REENTRY_ALT_KM:
        return None
    # da/dt = -B rho(h) sqrt(mu a): the observed rate at h0 fixes B, so only the density
    # ratio matters below
    a_dot0 = -(2.0 / 3.0) * a0 * n_dot / n0
    rho0, _ = density(h0)
    inc = math.radians(el.inclination_deg)
    cos_i = math.cos(inc)

    t, h = 0.0, h0
    u = math.radians(el.argp_deg + el.mean_anomaly_deg)
    raan = math.radians(el.raan_deg)
    ts, hs, us, rs = [t], [h], [u], [raan]
    reentry: float | None = None
    while t < horizon_s:
        rho, scale = density(h)
        h_dot = a_dot0 * (rho / rho0) * math.sqrt((EARTH_RADIUS_KM + h) / a0)
        # Steps short enough that density changes by ~2% per step, at most 10 minutes
        dt = min(600.0, max(1.0, 0.02 * scale / abs(h_dot)))
        u_dot, raan_dot = _rates(h, cos_i)
        if h + h_dot * dt <= REENTRY_ALT_KM:
            dt = (REENTRY_ALT_KM - h) / h_dot
            reentry = t + dt
        t += dt
        h = REENTRY_ALT_KM if reentry is not None else h + h_dot * dt
        u += u_dot * dt
        raan += raan_dot * dt
        ts.append(t)
        hs.append(h)
        us.append(u)
        rs.append(raan)
        if reentry is not None:
            break
    return DecayTrack(
        epoch=el.epoch,
        inclination_rad=inc,
        t_s=ts,
        h_km=hs,
        u_rad=us,
        raan_rad=rs,
        reentry_s=reentry,
    )


def gmst_deg(when: datetime) -> float:
    """Greenwich mean sidereal time (degrees)."""
    jd = when.timestamp() / 86400.0 + 2440587.5
    return (280.46061837 + 360.98564736629 * (jd - 2451545.0)) % 360.0


def _wrap180(lon: float) -> float:
    return (lon + 180.0) % 360.0 - 180.0


def ground_point(track: DecayTrack, s: float) -> tuple[float, float]:
    """Sub-satellite (lat, lon) in degrees, s seconds after the element epoch.

    Past the last sample it carries on at the last sample's rates (the window can run past
    the nominal reentry: the object may stay up longer than estimated). Tracks of breakup
    fragments (app/orbital_breakup.py) bring their own propagation.
    """
    if not isinstance(track, DecayTrack):
        return track.point(s)
    ts = track.t_s
    if s >= ts[-1]:
        u_dot, raan_dot = _rates(track.h_km[-1], math.cos(track.inclination_rad))
        extra = s - ts[-1]
        u = track.u_rad[-1] + u_dot * extra
        raan = track.raan_rad[-1] + raan_dot * extra
    elif s <= ts[0]:
        u, raan = track.u_rad[0], track.raan_rad[0]
    else:
        j = bisect.bisect_right(ts, s)
        f = (s - ts[j - 1]) / (ts[j] - ts[j - 1])
        u = track.u_rad[j - 1] + f * (track.u_rad[j] - track.u_rad[j - 1])
        raan = track.raan_rad[j - 1] + f * (track.raan_rad[j] - track.raan_rad[j - 1])
    inc = track.inclination_rad
    x = math.cos(u) * math.cos(raan) - math.sin(u) * math.cos(inc) * math.sin(raan)
    y = math.cos(u) * math.sin(raan) + math.sin(u) * math.cos(inc) * math.cos(raan)
    z = math.sin(u) * math.sin(inc)
    lat = math.degrees(math.asin(max(-1.0, min(1.0, z))))
    when = track.epoch + timedelta(seconds=s)
    lon = _wrap180(math.degrees(math.atan2(y, x)) - gmst_deg(when))
    return lat, lon


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return math.degrees(math.atan2(x, y)) % 360.0


@dataclass(frozen=True)
class WatchEntry:
    elements: Elements
    kind: str
    track: DecayTrack
    reentry_utc: datetime
    half_window_s: float
    nominal_lat: float
    nominal_lon: float
    # Ground-track direction at the nominal breakup point
    heading_deg: float

    @property
    def plannable(self) -> bool:
        return abs(self.nominal_lat) <= MAX_PLAN_LAT_DEG


def assess(el: Elements, now: datetime) -> WatchEntry | None:
    """The object's estimated reentry, if it is near-circular and comes down within the horizon."""
    if el.eccentricity > MAX_ECCENTRICITY or el.perigee_km > MAX_PERIGEE_KM:
        return None
    age_s = (now - el.epoch).total_seconds()
    if age_s > MAX_ELEMENT_AGE_DAYS * 86400.0:
        return None
    horizon_s = max(0.0, age_s) + HORIZON_DAYS * 86400.0
    track = integrate_decay(el, horizon_s)
    if track is None or track.reentry_s is None:
        return None
    s = track.reentry_s
    lat, lon = ground_point(track, s)
    lat_b, lon_b = ground_point(track, s - 10.0)
    return WatchEntry(
        elements=el,
        kind=object_kind(el.name),
        track=track,
        reentry_utc=el.epoch + timedelta(seconds=s),
        half_window_s=REENTRY_WINDOW_FRACTION * s,
        nominal_lat=lat,
        nominal_lon=lon,
        heading_deg=_bearing_deg(lat_b, lon_b, lat, lon),
    )


def window_track(entry: WatchEntry, max_points: int = 12000) -> list[list[float]]:
    """The ground track flown during the reentry window: [lon, lat, minutes from nominal].

    A point a minute (about 460 km of track, short enough to draw as straight segments),
    spaced out further only for windows of more than four days either side.
    """
    s0 = entry.track.reentry_s or 0.0
    half = entry.half_window_s
    step = max(60.0, 2.0 * half / max_points)
    points: list[list[float]] = []
    k = 0
    while True:
        s = s0 - half + k * step
        if s > s0 + half + 1e-6:
            break
        lat, lon = ground_point(entry.track, s)
        points.append([round(lon, 2), round(lat, 2), round((s - s0) / 60.0, 1)])
        k += 1
    return points


def _read_feed_file(path: Path) -> tuple[list[dict], datetime] | None:
    try:
        payload = json.loads(path.read_text())
        records = payload["records"]
        fetched = datetime.fromisoformat(payload["fetched_utc"])
        return records, fetched
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _write_feed_file(path: Path, records: list[dict], fetched: datetime) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"fetched_utc": fetched.isoformat(), "records": records}))
    os.replace(tmp, path)


def _records_to_elements(records: list[dict]) -> list[Elements]:
    out: list[Elements] = []
    for rec in records:
        try:
            out.append(parse_tle(str(rec.get("tle0", "")), str(rec["tle1"]), str(rec["tle2"])))
        except (KeyError, ValueError, IndexError):
            continue
    return out


class ReentryWatch:
    """Loads the element feed and keeps each object's reentry estimate until the feed changes."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._source = "none"
        self._fetched: datetime | None = None
        self._loaded_at = 0.0
        self._screened = 0
        self._entries: dict[int, WatchEntry] = {}
        self._records: list[dict] = []

    def _load(self) -> None:
        records: list[dict] | None = None
        source = "none"
        fetched: datetime | None = None
        cached = _read_feed_file(CACHE_PATH) if CACHE_PATH.exists() else None
        if cached and time.time() - cached[1].timestamp() < FEED_TTL_S:
            records, fetched = cached
            source = "satnogs-cached"
        else:
            try:
                with httpx.Client(timeout=15.0, headers={"User-Agent": "4d-daos"}) as client:
                    resp = client.get(SATNOGS_TLE_URL)
                    resp.raise_for_status()
                    live = resp.json()
                if not isinstance(live, list) or not live:
                    raise ValueError("empty feed")
                fetched = datetime.now(timezone.utc)
                records = [
                    {k: r.get(k) for k in ("tle0", "tle1", "tle2", "norad_cat_id")} for r in live
                ]
                source = "satnogs-live"
                try:
                    _write_feed_file(CACHE_PATH, records, fetched)
                except OSError:
                    pass
            except (httpx.HTTPError, ValueError):
                if cached:
                    records, fetched = cached
                    source = "satnogs-cached"
                else:
                    snap = _read_feed_file(SNAPSHOT_PATH)
                    if snap:
                        records, fetched = snap
                        source = "bundled-snapshot"
        self.load_records(records or [], source, fetched, datetime.now(timezone.utc))

    def load_records(
        self, records: list[dict], source: str, fetched: datetime | None, now: datetime
    ) -> None:
        """Estimate every object's reentry from a feed's records, as of now."""
        self._records = records
        elements = _records_to_elements(records)
        entries: dict[int, WatchEntry] = {}
        for el in elements:
            entry = assess(el, now)
            if entry is not None:
                entries[el.norad_id] = entry
        self._entries = entries
        self._screened = len(elements)
        self._source = source
        self._fetched = fetched
        self._loaded_at = time.time()

    def _ensure(self) -> None:
        with self._lock:
            if self._loaded_at == 0.0 or time.time() - self._loaded_at > FEED_TTL_S:
                self._load()

    def get(self, norad_id: int) -> WatchEntry | None:
        self._ensure()
        return self._entries.get(norad_id)

    def feed(self) -> tuple[list[dict], str, datetime | None]:
        """The element feed's records, where they came from, and when they were fetched."""
        self._ensure()
        return self._records, self._source, self._fetched

    def snapshot(self, now: datetime | None = None) -> dict:
        """Objects coming down from now to the horizon, soonest first, then those whose
        window closed in the last few days (probably down already)."""
        self._ensure()
        now = now or datetime.now(timezone.utc)
        upcoming: list[tuple[datetime, WatchEntry]] = []
        recent: list[tuple[datetime, WatchEntry]] = []
        passed = 0
        for entry in self._entries.values():
            closes = entry.reentry_utc + timedelta(seconds=entry.half_window_s)
            if closes < now - timedelta(days=RECENT_DAYS):
                passed += 1
            elif closes < now:
                recent.append((entry.reentry_utc, entry))
            elif entry.reentry_utc <= now + timedelta(days=HORIZON_DAYS):
                upcoming.append((entry.reentry_utc, entry))
        upcoming.sort(key=lambda item: item[0])
        recent.sort(key=lambda item: item[0], reverse=True)
        return {
            "source": self._source,
            "fetched_utc": self._fetched.isoformat() if self._fetched else None,
            "generated_utc": now.isoformat(),
            "screened_count": self._screened,
            "passed_count": passed,
            "entries": [describe(entry, now) for _, entry in upcoming + recent],
        }


def describe(entry: WatchEntry, now: datetime) -> dict:
    el = entry.elements
    opens = entry.reentry_utc - timedelta(seconds=entry.half_window_s)
    closes = entry.reentry_utc + timedelta(seconds=entry.half_window_s)
    status = "likely_down" if closes < now else "in_window" if opens <= now else "upcoming"
    return {
        "norad_id": el.norad_id,
        "name": el.name,
        "kind": entry.kind,
        "epoch_utc": el.epoch.isoformat(),
        "elements_age_h": round((now - el.epoch).total_seconds() / 3600.0, 1),
        "perigee_km": round(el.perigee_km, 1),
        "apogee_km": round(el.apogee_km, 1),
        "inclination_deg": round(el.inclination_deg, 2),
        "decay_km_per_day": round(el.decay_km_per_day, 2),
        "reentry_utc": entry.reentry_utc.isoformat(),
        "window_half_h": round(entry.half_window_s / 3600.0, 2),
        "hours_to_reentry": round((entry.reentry_utc - now).total_seconds() / 3600.0, 2),
        "status": status,
        "nominal_lat": round(entry.nominal_lat, 3),
        "nominal_lon": round(entry.nominal_lon, 3),
        "heading_deg": round(entry.heading_deg, 1),
        "plannable": entry.plannable,
    }


reentry_watch = ReentryWatch()
