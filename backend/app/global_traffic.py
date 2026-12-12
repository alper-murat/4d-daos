from __future__ import annotations

import json
import math
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
import httpx

from .scenarios import FlightSeed


CACHE_PATH = Path(__file__).resolve().parent.parent / "data" / "opensky_global_cache.json"
CACHE_TTL_SEC = 45.0


def _wrap_lon_diff(lon_a: float, lon_b: float) -> float:
    d = (lon_a - lon_b + 180.0) % 360.0 - 180.0
    return abs(d)


def _synthetic_oceanic_corridor(lat0: float, lon0: float) -> list[FlightSeed]:
    """Fallback 36 regional transits when user clicks an unpopulated ocean/polar region."""
    cos_lat = max(0.25, math.cos(math.radians(lat0)))
    km_per_deg_lat = (math.pi / 180.0) * 6371.0
    km_per_deg_lon = km_per_deg_lat * cos_lat

    flights: list[FlightSeed] = []
    fl_choices = [320, 340, 350, 360, 370, 380, 390, 400, 410]
    for idx in range(36):
        # Mix E-W and N-S oceanic tracks across the breakup downrange corridor
        d_east = 80.0 + (idx % 6) * 65.0
        d_north = ((idx // 6) - 2.5) * 95.0
        mid_lon = lon0 + d_east / km_per_deg_lon
        mid_lat = lat0 + d_north / km_per_deg_lat

        track_deg = 75.0 if idx % 2 == 0 else 165.0
        if idx % 3 == 0:
            track_deg = (track_deg + 180.0) % 360.0
        tr = math.radians(track_deg)
        ux, uy = math.sin(tr), math.cos(tr)

        spd = 14.5
        back_km = 260.0
        fwd_km = 680.0
        flights.append(
            FlightSeed(
                callsign=f"OCN{100 + idx}",
                airline="Oceanic Track",
                aircraft_type="B789" if idx % 3 == 0 else "A359",
                origin="OCN",
                destination="TRK",
                orig_lat=max(-85.0, min(85.0, mid_lat - (uy * back_km) / km_per_deg_lat)),
                orig_lon=mid_lon - (ux * back_km) / km_per_deg_lon,
                dest_lat=max(-85.0, min(85.0, mid_lat + (uy * fwd_km) / km_per_deg_lat)),
                dest_lon=mid_lon + (ux * fwd_km) / km_per_deg_lon,
                cruise_fl=fl_choices[idx % len(fl_choices)],
                start_min=-8.0 + (idx % 10) * 2.5,
                speed_km_min=spd,
                is_widebody=True,
            )
        )
    return flights


class GlobalTrafficCache:
    def __init__(self) -> None:
        self._planes: list[list] = []
        self._timestamp_utc: str = ""
        self._last_fetch_mono: float = 0.0
        self._source: str = "empty"
        # One refresh at a time. Readers never take it: they read self._planes once into a
        # local and use that, and a refresh swaps in a new list instead of changing the old one.
        self._refresh_lock = threading.Lock()
        self._load_disk_cache()

    def _load_disk_cache(self) -> None:
        if not CACHE_PATH.exists():
            return
        try:
            data = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
            planes = data.get("planes") or []
            if planes:
                self._planes = planes
                self._timestamp_utc = data.get("timestamp_utc", "")
                self._source = "opensky-global-cached"
        except Exception:
            pass

    def _save_disk_cache(self) -> None:
        try:
            CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
            # Written whole to a temporary file and then renamed over the cache, so a crash or
            # a reader at startup never sees half a file
            tmp = CACHE_PATH.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_text(
                json.dumps(
                    {
                        "timestamp_utc": self._timestamp_utc,
                        "planes": self._planes,
                    }
                ),
                encoding="utf-8",
            )
            os.replace(tmp, CACHE_PATH)
        except Exception:
            pass

    def refresh_if_needed(self, force_refresh: bool = False) -> None:
        now_mono = time.monotonic()
        if (
            not force_refresh
            and self._planes
            and (now_mono - self._last_fetch_mono) < CACHE_TTL_SEC
        ):
            return
        # Another request is already refreshing: use the snapshot we hold rather than wait
        # up to 7 s for it, unless there is none yet
        if not self._refresh_lock.acquire(blocking=not self._planes):
            return
        try:
            # A request that waited for the lock finds what the other one just did: a fresh
            # snapshot, or a failed attempt (offline) that it must not repeat at once
            if force_refresh or (time.monotonic() - self._last_fetch_mono) >= CACHE_TTL_SEC:
                self._refresh(now_mono)
        finally:
            self._refresh_lock.release()

    def _refresh(self, now_mono: float) -> None:
        try:
            with httpx.Client(timeout=7.0) as client:
                resp = client.get("https://opensky-network.org/api/states/all")
                resp.raise_for_status()
                payload = resp.json()

            states = payload.get("states") or []
            parsed: list[list] = []
            for st in states:
                if len(st) < 11:
                    continue
                on_ground = bool(st[8])
                lon = st[5]
                lat = st[6]
                alt_m = st[7] if st[7] is not None else st[13]
                vel_ms = st[9]
                track_deg = st[10]
                if (
                    on_ground
                    or lon is None
                    or lat is None
                    or alt_m is None
                    or vel_ms is None
                    or track_deg is None
                ):
                    continue
                if float(alt_m) < 1000.0 or float(vel_ms) < 60.0:
                    continue
                callsign = (st[1] or st[0] or "ACFT").strip()[:8]
                country = (st[2] or "Unknown")[:22]
                parsed.append(
                    [
                        callsign,
                        country,
                        round(float(lon), 4),
                        round(float(lat), 4),
                        round(float(alt_m), 1),
                        round(float(vel_ms), 1),
                        round(float(track_deg), 1),
                    ]
                )

            if parsed:
                self._planes = parsed
                self._timestamp_utc = datetime.now(timezone.utc).isoformat()
                self._last_fetch_mono = now_mono
                self._source = "opensky-global-live"
                self._save_disk_cache()
                return
        except Exception:
            pass

        # Refresh failed (offline, timeout, OpenSky quota/429): whatever snapshot we
        # still hold was not refreshed, so it must no longer be reported as live.
        self._last_fetch_mono = now_mono
        if self._planes:
            self._source = "opensky-global-cached"

    def get_global_planes(self, limit: int = 3500, force_refresh: bool = False) -> dict:
        self.refresh_if_needed(force_refresh=force_refresh)
        # One read: a refresh in another thread may swap the list while this one samples it
        planes = self._planes
        source = self._source
        timestamp = self._timestamp_utc
        total = len(planes)
        if total == 0:
            return {
                "source": "empty",
                "timestamp_utc": datetime.now(timezone.utc).isoformat(),
                "total_airborne": 0,
                "returned_count": 0,
                "planes": [],
            }

        if total > limit > 0:
            step = total / float(limit)
            sampled = [planes[int(i * step)] for i in range(limit)]
        else:
            sampled = list(planes)

        return {
            "source": source,
            "timestamp_utc": timestamp or datetime.now(timezone.utc).isoformat(),
            "total_airborne": total,
            "returned_count": len(sampled),
            "planes": sampled,
        }

    def extract_corridor_flights(
        self,
        lat0: float,
        lon0: float,
        max_flights: int = 90,
        allow_synthetic_fallback: bool = True,
    ) -> tuple[list[FlightSeed], str]:
        self.refresh_if_needed(force_refresh=False)
        cos_lat = max(0.25, math.cos(math.radians(lat0)))
        km_per_deg_lat = (math.pi / 180.0) * 6371.0
        km_per_deg_lon = km_per_deg_lat * cos_lat

        nearby: list[tuple[float, list]] = []
        for p in self._planes:  # evaluated once: the loop keeps the list it started with
            _, _, lon, lat, alt_m, vel_ms, _ = p
            if alt_m < 3500.0 or vel_ms < 110.0:
                continue
            if abs(lat - lat0) <= 7.5 and _wrap_lon_diff(lon, lon0) <= 9.5:
                dist_sq = (lat - lat0) ** 2 + (_wrap_lon_diff(lon, lon0) * cos_lat) ** 2
                nearby.append((dist_sq, p))

        nearby.sort(key=lambda item: item[0])
        flights: list[FlightSeed] = []
        for _, p in nearby[:max_flights]:
            callsign, country, lon, lat, alt_m, vel_ms, track_deg = p
            spd_km_min = max(10.0, min(18.0, float(vel_ms) * 0.06))
            tr_rad = math.radians(float(track_deg))
            ux, uy = math.sin(tr_rad), math.cos(tr_rad)
            back_km = spd_km_min * 10.0
            fwd_km = spd_km_min * 70.0
            orig_lon = float(lon) - (ux * back_km) / km_per_deg_lon
            orig_lat = max(-85.0, min(85.0, float(lat) - (uy * back_km) / km_per_deg_lat))
            dest_lon = float(lon) + (ux * fwd_km) / km_per_deg_lon
            dest_lat = max(-85.0, min(85.0, float(lat) + (uy * fwd_km) / km_per_deg_lat))
            fl = max(240, min(420, int(round((float(alt_m) / 30.48) / 10.0) * 10)))

            flights.append(
                FlightSeed(
                    callsign=callsign,
                    airline=country,
                    aircraft_type="ADSB",
                    origin="LIVE",
                    destination="ADSB",
                    orig_lat=orig_lat,
                    orig_lon=orig_lon,
                    dest_lat=dest_lat,
                    dest_lon=dest_lon,
                    cruise_fl=fl,
                    start_min=-10.0,
                    speed_km_min=round(spd_km_min, 2),
                    is_widebody=fl >= 370,
                )
            )

        if len(flights) >= 8:
            src = (
                "opensky-global-live"
                if self._source == "opensky-global-live"
                else "opensky-global-cached"
            )
            return flights, src

        if allow_synthetic_fallback:
            return _synthetic_oceanic_corridor(lat0, lon0), "synthetic-global-corridor"
        return [], "empty"


global_traffic_cache = GlobalTrafficCache()
