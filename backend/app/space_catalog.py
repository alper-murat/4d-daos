from __future__ import annotations

from datetime import datetime, timezone
import math
import threading
import time
import httpx

MU_EARTH_KM3_S2 = 398600.4418
EARTH_RADIUS_KM = 6371.0
CATALOG_TTL_SECONDS = 900.0  # 15 minutes
# After a failed refresh (offline, CelesTrak down or rate-limiting), try again sooner
CATALOG_RETRY_SECONDS = 60.0


def _wrap_lon180(lon: float) -> float:
    x = ((lon + 180.0) % 360.0 + 360.0) % 360.0 - 180.0
    return 180.0 if x == -180.0 else x


def _fallback_space_catalog() -> list[dict]:
    items: list[dict] = [
        {
            "id": "ISS",
            "norad_id": 25544,
            "name": "ISS (ZARYA)",
            "kind": "station",
            "alt_km": 420.0,
            "inclination_deg": 51.6,
            "raan_deg": -68.0,
            "phase0_deg": 28.0,
            "period_min": 92.9,
            "velocity_kms": 7.66,
            "operator": "NASA / ESA / JAXA / CSA",
            "risk_note": "Crewed LEO station · Active PDAM debris avoidance corridor",
            "show_orbit_ring": True,
        },
        {
            "id": "CSS",
            "norad_id": 48274,
            "name": "TIANGONG (CSS)",
            "kind": "station",
            "alt_km": 390.0,
            "inclination_deg": 41.5,
            "raan_deg": 52.0,
            "phase0_deg": 142.0,
            "period_min": 92.3,
            "velocity_kms": 7.68,
            "operator": "CMSA",
            "risk_note": "Crewed orbital station · 390 km pressurized research module",
            "show_orbit_ring": True,
        },
        {
            "id": "HST",
            "norad_id": 20580,
            "name": "HUBBLE (HST)",
            "kind": "satellite",
            "alt_km": 535.0,
            "inclination_deg": 28.5,
            "raan_deg": -118.0,
            "phase0_deg": 74.0,
            "period_min": 95.3,
            "velocity_kms": 7.59,
            "operator": "NASA / ESA",
            "risk_note": "Space telescope · Optical observatory in low-inclination LEO",
            "show_orbit_ring": True,
        },
        {
            "id": "S2A",
            "norad_id": 40697,
            "name": "SENTINEL-2A",
            "kind": "satellite",
            "alt_km": 786.0,
            "inclination_deg": 98.6,
            "raan_deg": -14.0,
            "phase0_deg": 210.0,
            "period_min": 100.6,
            "velocity_kms": 7.45,
            "operator": "ESA / EU SST",
            "risk_note": "Sun-synchronous EO payload · Screened against polar debris flux",
            "show_orbit_ring": True,
        },
        {
            "id": "NOAA20",
            "norad_id": 43013,
            "name": "NOAA-20",
            "kind": "satellite",
            "alt_km": 824.0,
            "inclination_deg": 98.7,
            "raan_deg": 84.0,
            "phase0_deg": 118.0,
            "period_min": 101.4,
            "velocity_kms": 7.43,
            "operator": "NOAA",
            "risk_note": "Polar weather satellite · Upper-air wind telemetry feed",
            "show_orbit_ring": False,
        },
        {
            "id": "TERRA",
            "norad_id": 25994,
            "name": "TERRA-EOS",
            "kind": "satellite",
            "alt_km": 705.0,
            "inclination_deg": 98.2,
            "raan_deg": -145.0,
            "phase0_deg": 315.0,
            "period_min": 98.9,
            "velocity_kms": 7.50,
            "operator": "NASA",
            "risk_note": "Earth observation flagship · Sun-synchronous 705 km shell",
            "show_orbit_ring": False,
        },
    ]

    for plane in range(4):
        raan = -135.0 + plane * 90.0
        for slot in range(12):
            items.append(
                {
                    "id": f"STAR-P{plane + 1}-{slot + 1}",
                    "norad_id": 51000 + plane * 12 + slot,
                    "name": f"LEO-SAT P{plane + 1}-{slot + 1:02d}",
                    "kind": "constellation",
                    "alt_km": 550.0,
                    "inclination_deg": 53.0,
                    "raan_deg": raan,
                    "phase0_deg": float((slot * 30 + plane * 11) % 360),
                    "period_min": 95.6,
                    "velocity_kms": 7.58,
                    "operator": "Commercial LEO Mesh",
                    "risk_note": "Operational broadband shell · Autonomous CA maneuvering enabled",
                    "show_orbit_ring": slot == 0,
                }
            )

    debris_shells = [
        ("COSMOS-1408 DEB", 495.0, 82.5, -55.0, 94.5, 7.62),
        ("FENGYUN-1C DEB", 850.0, 98.9, 32.0, 101.9, 7.42),
        ("SL-16 R/B DEB", 635.0, 74.0, 128.0, 97.4, 7.54),
    ]
    for s_idx, (label, alt_km, incl, raan_base, period, vel) in enumerate(debris_shells):
        for k in range(12):
            alt_jitter = float(((k * 17) % 29) - 14)
            items.append(
                {
                    "id": f"DEB-{s_idx + 1}-{k + 1}",
                    "norad_id": 80000 + s_idx * 100 + k,
                    "name": f"{label}-{k + 101}",
                    "kind": "debris",
                    "alt_km": alt_km + alt_jitter,
                    "inclination_deg": incl,
                    "raan_deg": _wrap_lon180(raan_base + (k % 3) * 18.0),
                    "phase0_deg": float((k * 30 + s_idx * 23) % 360),
                    "period_min": period,
                    "velocity_kms": vel,
                    "operator": "Tracked Uncontrolled Fragment",
                    "risk_note": "High-energy LEO conjunction fragment · Monitored by 4D-DAOS Space Screen",
                    "show_orbit_ring": k == 0 and s_idx < 2,
                }
            )
    return items


def _gp_to_record(
    rec: dict,
    kind: str,
    operator: str,
    risk_note: str,
    show_orbit_ring: bool = False,
    short_id: str | None = None,
) -> dict | None:
    try:
        name = str(rec.get("OBJECT_NAME") or "").strip()
        norad_id = int(rec.get("NORAD_CAT_ID") or 0)
        mean_motion = float(rec.get("MEAN_MOTION") or 0.0)
        incl = float(rec.get("INCLINATION") or 0.0)
        raan = float(rec.get("RA_OF_ASC_NODE") or 0.0)
        mean_anom = float(rec.get("MEAN_ANOMALY") or 0.0)
        if not name or norad_id <= 0 or mean_motion <= 0.5:
            return None

        period_min = 1440.0 / mean_motion
        n_rad_s = (2.0 * math.pi) / (period_min * 60.0)
        semi_major_km = (MU_EARTH_KM3_S2 / (n_rad_s * n_rad_s)) ** (1.0 / 3.0)
        alt_km = max(250.0, min(1800.0, semi_major_km - EARTH_RADIUS_KM))
        vel_kms = math.sqrt(MU_EARTH_KM3_S2 / semi_major_km)

        return {
            "id": short_id or f"NORAD-{norad_id}",
            "norad_id": norad_id,
            "name": name[:34],
            "kind": kind,
            "alt_km": round(alt_km, 1),
            "inclination_deg": round(incl, 2),
            "raan_deg": round(_wrap_lon180(raan), 2),
            "phase0_deg": round(mean_anom % 360.0, 2),
            "period_min": round(period_min, 2),
            "velocity_kms": round(vel_kms, 2),
            "operator": operator,
            "risk_note": risk_note,
            "show_orbit_ring": show_orbit_ring,
        }
    except Exception:
        return None


class SpaceCatalogCache:
    def __init__(self) -> None:
        self._cached_objects: list[dict] = _fallback_space_catalog()
        self._source: str = "cached-gp-catalog"
        self._last_fetch_ts: float = 0.0
        self._ttl: float = CATALOG_TTL_SECONDS
        # One refresh at a time; the others serve what is cached (the built-in catalog at worst)
        self._refresh_lock = threading.Lock()
        self._timestamp_utc: str = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def get_catalog(self, force_refresh: bool = False) -> dict:
        now = time.time()
        stale = (now - self._last_fetch_ts) > self._ttl
        if (force_refresh or self._last_fetch_ts == 0.0 or stale) and self._refresh_lock.acquire(blocking=False):
            try:
                self._refresh_from_celestrak()
            finally:
                self._refresh_lock.release()

        # One read of each: a refresh in another thread swaps them, never changes them in place
        objects = self._cached_objects
        return {
            "source": self._source,
            "timestamp_utc": self._timestamp_utc,
            "count": len(objects),
            "objects": objects,
        }

    def _refresh_from_celestrak(self) -> None:
        groups = [
            ("stations", "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json"),
            ("science", "https://celestrak.org/NORAD/elements/gp.php?GROUP=science&FORMAT=json"),
            ("starlink", "https://celestrak.org/NORAD/elements/gp.php?GROUP=starlink&FORMAT=json"),
            ("debris", "https://celestrak.org/NORAD/elements/gp.php?GROUP=cosmos-1408-debris&FORMAT=json"),
        ]
        objects: list[dict] = []
        seen_norad: set[int] = set()

        try:
            with httpx.Client(timeout=3.5) as client:
                raw_by_group: dict[str, list[dict]] = {}
                for gname, url in groups:
                    try:
                        resp = client.get(url)
                        resp.raise_for_status()
                        data = resp.json()
                        if isinstance(data, list):
                            raw_by_group[gname] = data
                    except Exception:
                        raw_by_group[gname] = []

            # 1. Crewed Stations (ISS, CSS Tiangong)
            for rec in raw_by_group.get("stations", []):
                nid = int(rec.get("NORAD_CAT_ID") or 0)
                nm = str(rec.get("OBJECT_NAME") or "").upper()
                if nid in (25544, 48274) or ("ISS" in nm and "DEB" not in nm) or "CSS" in nm or "TIANHE" in nm:
                    short_id = "ISS" if (nid == 25544 or "ISS" in nm) else "CSS" if (nid == 48274 or "CSS" in nm or "TIANHE" in nm) else None
                    if nid in seen_norad:
                        continue
                    item = _gp_to_record(
                        rec,
                        kind="station",
                        operator="CelesTrak GP · Crewed Station",
                        risk_note="Live NORAD GP orbital elements · Active PDAM screening corridor",
                        show_orbit_ring=True,
                        short_id=short_id,
                    )
                    if item:
                        seen_norad.add(nid)
                        objects.append(item)
                        if len([o for o in objects if o["kind"] == "station"]) >= 3:
                            break

            # 2. Flagship EO & Science Satellites (Hubble, Sentinel-2, NOAA, Terra, Aqua, etc.)
            flagship_tokens = ("HST", "HUBBLE", "SENTINEL-2", "NOAA 20", "NOAA-20", "TERRA", "AQUA", "LANDSAT")
            sci_list = raw_by_group.get("science", [])
            for rec in sci_list:
                nm = str(rec.get("OBJECT_NAME") or "").upper()
                nid = int(rec.get("NORAD_CAT_ID") or 0)
                if nid in seen_norad:
                    continue
                if any(tok in nm for tok in flagship_tokens):
                    short_id = (
                        "HST" if "HST" in nm or "HUBBLE" in nm
                        else "S2A" if "SENTINEL-2A" in nm
                        else "NOAA20" if "NOAA 20" in nm or "NOAA-20" in nm
                        else "TERRA" if "TERRA" in nm
                        else None
                    )
                    item = _gp_to_record(
                        rec,
                        kind="satellite",
                        operator="CelesTrak GP · Earth / Space Science",
                        risk_note="Live NORAD GP ephemeris · Screened for ascent/re-entry conjunctions",
                        show_orbit_ring=len([o for o in objects if o["kind"] == "satellite"]) < 3,
                        short_id=short_id,
                    )
                    if item:
                        seen_norad.add(nid)
                        objects.append(item)
                        if len([o for o in objects if o["kind"] == "satellite"]) >= 6:
                            break

            # 3. Sample up to 48 Starlink constellation craft across orbital planes
            star_raw = raw_by_group.get("starlink", [])
            if star_raw:
                step = max(1, len(star_raw) // 48)
                const_count = 0
                for rec in star_raw[::step]:
                    nid = int(rec.get("NORAD_CAT_ID") or 0)
                    if nid in seen_norad:
                        continue
                    item = _gp_to_record(
                        rec,
                        kind="constellation",
                        operator="CelesTrak GP · Commercial LEO Mesh",
                        risk_note="Live Starlink GP shell · Autonomous collision-avoidance enabled",
                        show_orbit_ring=const_count in (0, 12, 24, 36),
                    )
                    if item:
                        seen_norad.add(nid)
                        objects.append(item)
                        const_count += 1
                        if const_count >= 48:
                            break

            # 4. Sample up to 36 Cosmos-1408 orbital debris fragments
            deb_raw = raw_by_group.get("debris", [])
            if deb_raw:
                step = max(1, len(deb_raw) // 36)
                deb_count = 0
                for rec in deb_raw[::step]:
                    nid = int(rec.get("NORAD_CAT_ID") or 0)
                    if nid in seen_norad:
                        continue
                    item = _gp_to_record(
                        rec,
                        kind="debris",
                        operator="CelesTrak GP · Tracked Orbital Debris",
                        risk_note="Live NORAD COSMOS-1408 debris fragment · High-energy conjunction hazard",
                        show_orbit_ring=deb_count in (0, 18),
                        short_id="DEB-1-1" if deb_count == 0 else None,
                    )
                    if item:
                        seen_norad.add(nid)
                        objects.append(item)
                        deb_count += 1
                        if deb_count >= 36:
                            break

            if len(objects) >= 20:
                self._cached_objects = objects
                self._source = "celestrak-live"
                self._last_fetch_ts = time.time()
                self._ttl = CATALOG_TTL_SECONDS
                self._timestamp_utc = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                return
        except Exception:
            pass

        # Failed: what we hold was not refreshed, so it is no longer live; retry in a minute
        # rather than serve the stale or built-in catalog for the full 15
        self._last_fetch_ts = time.time()
        self._ttl = CATALOG_RETRY_SECONDS
        if self._source == "celestrak-live":
            self._source = "celestrak-cached"


space_catalog_cache = SpaceCatalogCache()
