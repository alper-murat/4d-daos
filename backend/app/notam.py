from __future__ import annotations

import math
import re
from datetime import datetime, timedelta, timezone

from shapely.affinity import translate
from shapely.geometry import Polygon, box

from .airspace import TRACK_SEGMENT_KM
from .models import NotamResponse, SafetyCheck, SimulationResponse
from .safety import notam_lines


_WORLD_LONLAT = box(-180.0, -90.0, 180.0, 90.0)


def _wrap_lon180(lon: float) -> float:
    return ((lon + 180.0) % 360.0) - 180.0


def _format_position(lat: float, lon: float) -> str:
    lon_w = _wrap_lon180(lon)
    return (
        f"{abs(lat):.2f}{'S' if lat < 0 else 'N'} "
        f"{abs(lon_w):.2f}{'W' if lon_w < 0 else 'E'}"
    )


# NOTAM text is plain ASCII: the band labels (FL360\u2013FL450) keep their en dash everywhere
# else (the UI splits on it), so it is swapped here only
_ASCII = str.maketrans({"\u2013": "-", "\u2014": "-", "\u2192": "->", "\u00d7": "X", "\u00b7": "-", "\u00b0": " DEG", "\u2264": "<=", "\u2265": ">="})
# A FIR list entry: four letters followed by its name in brackets, a slash or the end of the
# line, so the words of "NOMINAL FINAL PASS 40.0N 10.0W" (a tracked object) are not read as one
_ICAO_LOCATION = re.compile(r"\b[A-Z]{4}\b(?=\s*(?:\(|/|$))")


def _ascii(text: str) -> str:
    return text.translate(_ASCII).encode("ascii", "replace").decode("ascii")


def _firs(fir_codes: str) -> list[str]:
    """The ICAO location indicators in a scenario's FIR line ("KZMA (Miami) / TJZS ..." ->
    KZMA, TJZS); none for a dropped pin or a tracked object, whose FIRs are not known."""
    return _ICAO_LOCATION.findall(fir_codes)


def _q_line(firs: list[str], ring: list[list[float]]) -> str | None:
    """ICAO Q) line: FIR / NOTAM code / traffic / purpose / scope / lower / upper / centre and
    radius. QRDCA (danger area, activated) for IFR and VFR traffic (IV), for briefing and
    operations (BO), a navigation warning (W): what the FAA files for a launch's debris (Starship
    Flight 10, B1346/25: Q) MMFR/QRDCA/IV/BO/W/000/999/). Upper limit FL450, as F) and G).
    The FIR is the first listed, where the event is; A) lists them all."""
    if not firs or len(ring) < 3:
        return None
    fir = firs[0]
    lons = [p[0] for p in ring]
    lats = [p[1] for p in ring]
    clat = (min(lats) + max(lats)) / 2.0
    clon = (min(lons) + max(lons)) / 2.0
    # Radius in NM round the centre that covers the whole static closure (equirectangular)
    kx = math.cos(math.radians(clat))
    r_nm = max(math.hypot((lo - clon) * kx, la - clat) for lo, la in ring) * 60.0
    r_nm = min(999, int(math.ceil(r_nm)))
    lat_d, lat_m = divmod(round(abs(clat) * 60), 60)
    lon_w = _wrap_lon180(clon)
    lon_d, lon_m = divmod(round(abs(lon_w) * 60), 60)
    pos = f"{lat_d:02d}{lat_m:02d}{'S' if clat < 0 else 'N'}{lon_d:03d}{lon_m:02d}{'W' if lon_w < 0 else 'E'}{r_nm:03d}"
    return f"Q) {fir}/QRDCA/IV/BO/W/000/450/{pos}"


def _ring_to_lists(coords) -> list[list[float]]:
    return [[round(float(x), 4), round(float(y), 4)] for x, y in coords]


def _geojson_polygon(ring: list[list[float]]) -> dict:
    """RFC 7946 geometry for a [lon, lat] ring kept continuous around its origin.

    Rings near the antimeridian can carry longitudes beyond +/-180. GeoJSON needs
    them in [-180, 180], split into a MultiPolygon where the ring crosses the line.
    """
    lons = [p[0] for p in ring]
    if min(lons) >= -180.0 and max(lons) <= 180.0:
        return {"type": "Polygon", "coordinates": [ring]}

    poly = Polygon(ring)
    if not poly.is_valid:
        poly = poly.buffer(0)
    parts: list[Polygon] = []
    for shift in (-360.0, 0.0, 360.0):
        clipped = translate(poly, xoff=shift).intersection(_WORLD_LONLAT)
        if clipped.is_empty:
            continue
        geoms = getattr(clipped, "geoms", [clipped])
        parts.extend(g for g in geoms if isinstance(g, Polygon) and not g.is_empty)

    if len(parts) == 1:
        return {"type": "Polygon", "coordinates": [_ring_to_lists(parts[0].exterior.coords)]}
    return {
        "type": "MultiPolygon",
        "coordinates": [[_ring_to_lists(p.exterior.coords)] for p in parts],
    }


def build_digital_notam(sim: SimulationResponse, check: SafetyCheck | None = None) -> NotamResponse:
    """Format ICAO/FAA-style Digital NOTAM advisory + AIXM-style GeoJSON FeatureCollection."""
    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    rw = sim.reentry_window
    if rw is not None and rw.opens_utc is not None:
        # A tracked object's plan is for its nominal reentry, not for now
        now = datetime.fromisoformat(rw.opens_utc).replace(second=0, microsecond=0)
    end_dt = now + timedelta(minutes=60)
    t_start = now.strftime("%y%m%d%H%M")
    t_end = end_dt.strftime("%y%m%d%H%M")

    # Minutes a controller's Hold keeps each band closed after its debris has gone
    held_min: dict[str, int] = {}
    for sl in sim.hazard_slices:
        if sl.held:
            held_min[sl.band_id] = held_min.get(sl.band_id, 0) + 2

    band_lines: list[str] = []
    for b in sim.band_reopen_schedule:
        if b.first_active_min is None:
            band_lines.append(f"  - {b.band_label:<13}: NO RESTRICTION (CLEAR ALL PERIOD)")
        else:
            t_open = (now + timedelta(minutes=b.reopen_min)).strftime("%H%MZ")
            t_act = (now + timedelta(minutes=b.first_active_min)).strftime("%H%MZ")
            band_lines.append(
                f"  - {b.band_label:<13}: ACTIVE {t_act} -> REOPENS {t_open} "
                f"(T+{b.reopen_min:02d}M"
                + (f" INCL {held_min[b.band_id]}M HOLD" if b.band_id in held_min else "")
                + f", PEAK {b.peak_area_km2:,.0f} KM2)"
            )

    econ = sim.economics
    compliance = (
        "COMPLIANT"
        if econ.risk_compliant
        else f"NOT MET FOR {econ.risk_violations} FLIGHT{'S' if econ.risk_violations != 1 else ''}"
    )
    m = sim.engine_metrics
    if sim.reentry_window is not None:
        buffer_line = (
            f"   LATERAL EXTENT: DEBRIS FOOTPRINT +/-{m.conformal_margin_km:.1f} KM, CUT INTO "
            f"{TRACK_SEGMENT_KM:.0f} KM STRETCHES ALONG TRACK. EACH STRETCH CLOSED PER BAND ONLY WHILE "
            "DEBRIS CROSSES IT (REENTRY DEBRIS TOO SPARSE TO SPLIT ACROSS TRACK)."
        )
    else:
        engine = "SURROGATE" if m.engine_used == "surrogate" else "MONTE CARLO"
        coverage = (
            f"{m.conformal_coverage_pct:.1f}% HELD-OUT COVERAGE"
            if m.conformal_coverage_pct is not None
            else "UNCALIBRATED"
        )
        buffer_line = f"   CONFORMAL BUFFER: +/-{m.conformal_margin_km:.1f} KM ({engine}, {coverage})."

    position = _format_position(sim.scenario.breakup_lat, sim.scenario.breakup_lon)
    if sim.breakup_alt_km is not None:
        position += f" AT {sim.breakup_alt_km:.0f} KM"
    rw = sim.reentry_window
    if rw is not None and rw.half_width_min > 0.0:
        event_lines = [
            f"E) UNCONTROLLED REENTRY OF SPACE OBJECT, NOMINAL BREAKUP NEAR {position}.",
            f"   BREAKUP WINDOW T+00 TO T+{rw.closes_min:02.0f}M (+/-{rw.half_width_min:.0f} MIN, "
            f"PREDICTED {rw.lead_min:.0f} MIN AHEAD), "
            f"+/-{rw.along_track_km:,.0f} KM ALONG TRACK {sim.scenario.heading_deg:03.0f} DEG TRUE.",
        ]
        if rw.replan_min is not None and rw.observed_breakup_min is not None:
            event_lines.append(
                f"   AMENDED T+{rw.replan_min:02.0f}M: BREAKUP OBSERVED T+{rw.observed_breakup_min:g}M AT NOMINAL "
                f"POINT. CLOSURES FROM T+{rw.replan_min:02.0f}M FOLLOW THE OBSERVED DEBRIS."
            )
    elif rw is not None:
        event_lines = [f"E) UNCONTROLLED REENTRY OF SPACE OBJECT, BREAKUP OBSERVED NEAR {position}."]
    else:
        event_lines = [f"E) SPACE LAUNCH BREAKUP EVENT NEAR {position}."]

    firs = _firs(sim.scenario.fir_codes)
    q_line = _q_line(firs, sim.static_closure_polygon)
    # E) opens with what is closed; the bands' own times follow in it (D) cannot carry levels)
    event_lines[0] = "E) DEBRIS HAZARD AREA, CLOSED BY FL BAND AND TIME (ADVISORY ONLY). " + event_lines[0][3:]
    notam_text = "\n".join(
        [
            *([q_line] if q_line else []),
            f"A) {' '.join(firs) if firs else sim.scenario.fir_codes}",
            f"B) {t_start}  C) {t_end} EST",
            *event_lines,
            "   BAND RELEASE SCHEDULE (HIGHEST BANDS REOPEN FIRST):",
            *band_lines,
            f"   PEAK AIRCRAFT IMPACT RISK PC {sim.economics.max_aircraft_risk_pc:.2E} "
            f"(CRITERION: < {sim.engine_metrics.risk_threshold_pc:.2E}, FRAGMENTS > 1 G): {compliance}.",
            buffer_line,
            *(notam_lines(check) if check is not None else []),
            f"   ESTIMATED VOLUME-HOURS SAVED: {sim.economics.volume_hours_saved_pct:.1f}% "
            f"VS FULL-HEIGHT STATIC CLOSURE.",
            "   FINAL CLOSURE AND REOPENING DECISIONS REMAIN WITH THE ANSP / ATC.",
            "F) SFC   G) FL450",
        ]
    )
    notam_text = _ascii(notam_text)

    features: list[dict] = []
    if len(sim.static_closure_polygon) >= 3:
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "feature_type": "CONVENTIONAL_STATIC_NOTAM",
                    "band_label": "SFC-FL450",
                    "lower_fl": 0,
                    "upper_fl": 450,
                    "valid_from_min": 0,
                    "valid_to_min": 60,
                    "area_km2": sim.economics.static_area_km2,
                },
                "geometry": _geojson_polygon(sim.static_closure_polygon),
            }
        )

    for sl in sim.hazard_slices:
        # The T+60 slot is past the hour the NOTAM covers (it would be valid from 60 to 60)
        if len(sl.polygon_lonlat) < 3 or sl.time_min >= 60:
            continue
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "feature_type": "4D_DAOS_HAZARD_SLICE",
                    "band_id": sl.band_id,
                    "band_label": sl.band_label,
                    "lower_fl": sl.lower_fl,
                    "upper_fl": sl.upper_fl,
                    "lower_m": sl.lower_m,
                    "upper_m": sl.upper_m,
                    "valid_from_min": sl.time_min,
                    "valid_to_min": min(60, sl.time_min + 2),
                    "area_km2": sl.area_km2,
                    "active_fragments": sl.active_fragments,
                    "peak_risk_pc": sl.peak_risk_pc,
                    "conformal_margin_km": sl.conformal_margin_km,
                    # Kept closed by a controller's Hold, not by debris
                    "held": sl.held,
                },
                "geometry": _geojson_polygon(sl.polygon_lonlat),
            }
        )

    aixm_geojson = {
        "type": "FeatureCollection",
        "name": f"4D-DAOS_{sim.scenario.scenario_id}",
        "generated_utc": now.isoformat(),
        # RFC 7946: GeoJSON is WGS 84 lon/lat, and has no "crs" member any more
        "features": features,
    }

    return NotamResponse(notam_text=notam_text, aixm_geojson=aixm_geojson)
