from __future__ import annotations

from datetime import datetime, timedelta, timezone

from .models import NotamResponse, SimulationResponse


def build_digital_notam(sim: SimulationResponse) -> NotamResponse:
    """Format ICAO/FAA-style Digital NOTAM advisory + AIXM-style GeoJSON FeatureCollection."""
    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    end_dt = now + timedelta(minutes=60)
    t_start = now.strftime("%y%m%d%H%M")
    t_end = end_dt.strftime("%y%m%d%H%M")

    band_lines: list[str] = []
    for b in sim.band_reopen_schedule:
        if b.first_active_min is None:
            band_lines.append(f"  - {b.band_label:<13}: NO RESTRICTION (CLEAR ALL PERIOD)")
        else:
            t_open = (now + timedelta(minutes=b.reopen_min)).strftime("%H%MZ")
            t_act = (now + timedelta(minutes=b.first_active_min)).strftime("%H%MZ")
            band_lines.append(
                f"  - {b.band_label:<13}: ACTIVE {t_act} -> REOPENS {t_open} "
                f"(T+{b.reopen_min:02d}M, PEAK {b.peak_area_km2:,.0f} KM2)"
            )

    notam_text = "\n".join(
        [
            f"A) {sim.scenario.fir_codes}",
            f"B) {t_start}  C) {t_end} EST",
            "D) TIME-PHASED 4D DYNAMIC DEBRIS RESPONSE AREA (SHADOW-MODE ADVISORY)",
            f"E) SPACE LAUNCH/REENTRY BREAKUP EVENT NEAR {sim.scenario.breakup_lat:.2f}N "
            f"{abs(sim.scenario.breakup_lon):.2f}{'W' if sim.scenario.breakup_lon < 0 else 'E'}.",
            "   4D-DAOS LAYERED AIRSPACE RELEASE SCHEDULE (TOP-DOWN REOPENING):",
            *band_lines,
            f"   SAFETY THRESHOLD: AIRCRAFT IMPACT RISK PC < {sim.economics.max_aircraft_risk_pc:.2e} "
            f"(CRITERION: < 1.00E-07, KE > 15 J).",
            f"   CONFORMAL BUFFER: +/-{sim.engine_metrics.conformal_margin_km:.1f} KM "
            f"({sim.engine_metrics.conformal_coverage_pct:.1f}% CALIBRATED COVERAGE).",
            f"   ESTIMATED 4D VOLUME-HOURS SAVED: {sim.economics.volume_hours_saved_pct:.1f}% "
            f"VS MONOLITHIC STATIC CLOSURE.",
            "   AUTHORITY NOTICE: FINAL CLOSURE & REOPENING AUTHORITY REMAINS WITH DESIGNATED ANSP / ATC.",
            "F) SFC   G) FL450",
        ]
    )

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
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [sim.static_closure_polygon],
                },
            }
        )

    for sl in sim.hazard_slices:
        if len(sl.polygon_lonlat) < 3:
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
                },
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [sl.polygon_lonlat],
                },
            }
        )

    aixm_geojson = {
        "type": "FeatureCollection",
        "name": f"4D-DAOS_{sim.scenario.scenario_id}",
        "generated_utc": now.isoformat(),
        "crs": {"type": "name", "properties": {"name": "urn:ogc:def:crs:OGC:1.3:CRS84"}},
        "features": features,
    }

    return NotamResponse(notam_text=notam_text, aixm_geojson=aixm_geojson)
