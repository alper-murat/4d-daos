from __future__ import annotations

from collections import OrderedDict
from contextlib import asynccontextmanager
import io
import math
from datetime import timedelta
import struct
import threading
import time
import zlib
import anyio
import httpx
import numpy as np
from PIL import Image
from fastapi import FastAPI, HTTPException, Query, Response
from fastapi.middleware.cors import CORSMiddleware

from .airspace import (
    STATIC_BUFFER_KM,
    build_4d_hazard_slices,
    margin_regime,
    mc_margins,
    track_segment_closures,
    compute_band_reopen_schedule,
    extend_band_holds,
    risk_threshold_margin_multiplier,
)
from .global_traffic import _synthetic_oceanic_corridor, global_traffic_cache
from .ml_surrogate import surrogate_engine
from .models import (
    ConjunctionsResponse,
    EngineMetrics,
    GlobalPlanesResponse,
    NotamResponse,
    OrbitalBreakupResponse,
    ReentryWindow,
    SafetyCheck,
    ScenarioSummary,
    SimulationRequest,
    SimulationResponse,
    SpaceCatalogResponse,
    SurrogateValidationResponse,
    WatchlistResponse,
    WatchTrackResponse,
    WindLayer,
)
from .notam import build_digital_notam
from .safety import PlanContext, run_safety_check
from .physics import ground_speed_ms, local_km_to_lonlat, run_monte_carlo_dispersion
from .sensors import fuse_uncertainty
from .scenarios import (
    SCENARIOS,
    ScenarioDefinition,
    build_custom_scenario,
    build_ascent,
    build_rocket_trajectory,
    build_tracked_reentry_scenario,
    fetch_live_opensky_flights,
    fetch_live_wind_at_coords,
    fetch_live_wind_profile,
    get_scenario,
    reentry_half_width_min,
)


# Space-based infrared sees a reentry breakup within about a minute
DETECTION_LATENCY_MIN = 1.0
# The breakup the demo "sees": on time, at the nominal point (seconds after nominal)
OBSERVED_OFFSET_S = 0.0
# The forecast plan closes each stretch a slot early and late for the spread in breakup
# time. Once the breakup is seen its time is known, so the re-issued closures don't.
OBSERVED_PAD_SLOTS = 0


def build_reentry_window(
    scenario: ScenarioDefinition, lead_min: float, breakup_alt_km: float
) -> ReentryWindow:
    """The reentry window planned for, and the stretch of ground track it covers."""
    s = scenario.summary
    half = reentry_half_width_min(lead_min)
    v_g = ground_speed_ms(s.initial_speed_ms, breakup_alt_km * 1000.0)
    half_km = v_g * half * 60.0 / 1000.0
    heading = np.radians(s.heading_deg)
    offsets = np.array([-half_km, 0.0, half_km])
    lons, lats = local_km_to_lonlat(
        offsets * np.sin(heading), offsets * np.cos(heading), s.breakup_lat, s.breakup_lon
    )
    return ReentryWindow(
        lead_min=lead_min,
        half_width_min=half,
        opens_min=0.0,
        nominal_min=half,
        closes_min=round(2.0 * half, 3),
        along_track_km=round(half_km, 1),
        ground_speed_kms=round(v_g / 1000.0, 2),
        track_lonlat=[
            [round(float(lon), 4), round(float(lat), 4), round(breakup_alt_km * 1000.0, 1)]
            for lon, lat in zip(lons, lats)
        ],
    )
from .conjunctions import conjunction_service
from .orbital_breakup import EVENTS as BREAKUP_EVENTS, FRAGMENT_ID_BASE, breakup_service
from .reentry_watch import reentry_watch, window_track
from .space_catalog import space_catalog_cache
from .traffic import evaluate_traffic_and_economics


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    # Sync endpoints run on worker threads, and the first surrogate call on a fresh worker
    # pays one-off setup. Warm one here; the first request reuses the idle warm thread, so
    # its timing (and the speedup shown on page load) is steady-state like the MC baseline.
    if surrogate_engine.is_loaded:
        await anyio.to_thread.run_sync(surrogate_engine._warm_predict)
    yield
    # The terrain proxy's connection pool (opened on the first tile) is closed with the app
    global _TERRAIN_HTTP_CLIENT
    if _TERRAIN_HTTP_CLIENT is not None:
        await _TERRAIN_HTTP_CLIENT.aclose()
        _TERRAIN_HTTP_CLIENT = None


app = FastAPI(
    title="4D-DAOS API",
    description="4D Dynamic Airspace Optimization System for rocket anomalies & uncontrolled reentries",
    version="1.0.0",
    lifespan=_lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _fmt_span_min(minutes: float) -> str:
    if minutes < 90.0:
        return f"{minutes:.0f} min"
    if minutes < 48.0 * 60.0:
        return f"{minutes / 60.0:.0f} h"
    return f"{minutes / 1440.0:.1f} days"


def _tracked_entry(object_id: int | None):
    """A watchlist object, or a fragment of the most recent orbital breakup."""
    if object_id is None:
        return None
    return breakup_service.get(object_id) or reentry_watch.get(object_id)


def _run_simulation(req: SimulationRequest) -> SimulationResponse:
    return _plan(req)[0]


def _default_breakup_alt_km(req: SimulationRequest) -> float:
    """The scenario's own breakup altitude, used when the request leaves it out."""
    if req.scenario_id == "tracked_reentry":
        # A tracked object's final pass uses the Iberia descent
        return SCENARIOS["iberian_reentry"].summary.default_breakup_alt_km
    if req.scenario_id == "custom_global" or (
        req.custom_breakup_lat is not None and req.custom_breakup_lon is not None
    ):
        return SCENARIOS["caribbean_breakup"].summary.default_breakup_alt_km
    return get_scenario(req.scenario_id).summary.default_breakup_alt_km



def _pin_traffic(lat: float, lon: float, use_live: bool) -> tuple[list, str]:
    """Traffic round a dropped pin or a tracked object: there is no scripted traffic there, so
    the live switch chooses between what is flying near it now and a synthetic corridor."""
    if use_live:
        return global_traffic_cache.extract_corridor_flights(
            lat, lon, max_flights=90, allow_synthetic_fallback=True
        )
    return _synthetic_oceanic_corridor(lat, lon), "synthetic-global-corridor"

# The plan and its independent check, by request. Both are deterministic for the same request
# (seeded physics, fixed surrogate), and the UI asks for the same plan two or three times in
# a row: /api/simulate, then /api/safety-check, then /api/notam on export. Only requests that
# read nothing live are kept: live wind, live traffic and the reentry watchlist change under
# them. A plan served from here repeats the timings measured when it was built.
_PLAN_CACHE: OrderedDict[str, tuple[SimulationResponse, PlanContext]] = OrderedDict()
_CHECK_CACHE: OrderedDict[str, SafetyCheck] = OrderedDict()
_PLAN_CACHE_MAX = 12  # a Monte Carlo plan with its debris frames is a few MB
_PLAN_CACHE_LOCK = threading.Lock()


def _cache_key(req: SimulationRequest) -> str | None:
    if req.use_live_wind or req.use_live_flights or req.scenario_id == "tracked_reentry":
        return None
    if req.breakup_alt_km is None:
        req = req.model_copy(update={"breakup_alt_km": _default_breakup_alt_km(req)})
    return req.model_dump_json()


def _cache_get(cache: OrderedDict, key: str | None):
    if key is None:
        return None
    with _PLAN_CACHE_LOCK:
        hit = cache.get(key)
        if hit is not None:
            cache.move_to_end(key)
        return hit


def _cache_put(cache: OrderedDict, key: str | None, value) -> None:
    if key is None:
        return
    with _PLAN_CACHE_LOCK:
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > _PLAN_CACHE_MAX:
            cache.popitem(last=False)


def _plan(req: SimulationRequest) -> tuple[SimulationResponse, PlanContext]:
    """The plan for this request, from the cache when it has been built before."""
    key = _cache_key(req)
    hit = _cache_get(_PLAN_CACHE, key)
    if hit is not None:
        return hit
    out = _build_plan(req)
    _cache_put(_PLAN_CACHE, key, out)
    return out


def _check(req: SimulationRequest) -> tuple[SimulationResponse, SafetyCheck]:
    """The plan and its independent check (a second, larger run), both cached."""
    sim, ctx = _plan(req)
    key = _cache_key(req)
    check = _cache_get(_CHECK_CACHE, key)
    if check is None:
        check = run_safety_check(ctx, sim)
        _cache_put(_CHECK_CACHE, key, check)
    return sim, check


def _build_plan(req: SimulationRequest) -> tuple[SimulationResponse, PlanContext]:
    """Build the plan, and keep what it was built from for the independent check."""
    if req.breakup_alt_km is None:
        req = req.model_copy(update={"breakup_alt_km": _default_breakup_alt_km(req)})
    is_tracked = req.scenario_id == "tracked_reentry"
    tracked_entry = None
    lead_min = req.reentry_lead_min
    is_custom = not is_tracked and (
        req.scenario_id == "custom_global"
        or (req.custom_breakup_lat is not None and req.custom_breakup_lon is not None)
    )

    if is_tracked:
        entry = _tracked_entry(req.tracked_norad_id)
        if entry is None:
            raise ValueError(
                f"Object {req.tracked_norad_id} is not on the reentry watchlist or in the latest breakup"
            )
        if not entry.plannable:
            raise ValueError(
                f"{entry.elements.name}'s nominal final pass is at {entry.nominal_lat:.0f} deg "
                "latitude, past the planner's 70 deg limit"
            )
        tracked_entry = entry
        lat, lon = entry.nominal_lat, entry.nominal_lon
        # A plan can't be made before the prediction it rests on: for a breakup fragment, no
        # earlier than the breakup
        since_epoch_min = (entry.reentry_utc - entry.elements.epoch).total_seconds() / 60.0
        lead_min = min(lead_min, round(since_epoch_min, 2))
        subtitle = None
        if entry.elements.norad_id >= FRAGMENT_ID_BASE:
            subtitle = (
                f"Fragment of an orbital breakup, down {_fmt_span_min(since_epoch_min)} after it "
                f"({entry.reentry_utc.isoformat()[:16].replace('T', ' ')} UTC)"
            )
        scenario = build_tracked_reentry_scenario(
            norad_id=entry.elements.norad_id,
            name=entry.elements.name,
            lat=lat,
            lon=lon,
            heading_deg=entry.heading_deg,
            reentry_utc=entry.reentry_utc.isoformat(),
            window_half_h=entry.half_window_s / 3600.0,
            subtitle=subtitle,
        )
        if req.use_live_wind:
            wind_profile, wind_source = fetch_live_wind_at_coords(lat, lon)
        else:
            wind_profile = list(scenario.cached_wind)
            wind_source = scenario.wind_label
        flights_override, flight_source = _pin_traffic(lat, lon, req.use_live_flights)
    elif is_custom:
        lat = req.custom_breakup_lat if req.custom_breakup_lat is not None else 41.0
        lon = req.custom_breakup_lon if req.custom_breakup_lon is not None else 29.0
        hdg = req.custom_heading_deg if req.custom_heading_deg is not None else 85.0
        scenario = build_custom_scenario(
            lat=lat,
            lon=lon,
            heading_deg=hdg,
            breakup_alt_km=req.breakup_alt_km,
        )
        if req.use_live_wind:
            wind_profile, wind_source = fetch_live_wind_at_coords(lat, lon)
        else:
            wind_profile = list(scenario.cached_wind)
            wind_source = scenario.wind_label
        flights_override, flight_source = _pin_traffic(lat, lon, req.use_live_flights)
    else:
        scenario = get_scenario(req.scenario_id)
        if req.use_live_wind:
            wind_profile, wind_source = fetch_live_wind_profile(req.scenario_id)
        else:
            wind_profile = list(scenario.cached_wind)
            wind_source = scenario.wind_label

        if req.use_live_flights:
            flights_override, flight_source = global_traffic_cache.extract_corridor_flights(
                scenario.summary.breakup_lat,
                scenario.summary.breakup_lon,
                max_flights=90,
                allow_synthetic_fallback=False,
            )
            if not flights_override:
                flights_override, flight_source = fetch_live_opensky_flights(req.scenario_id)
        else:
            flights_override, flight_source = None, "scripted-flights"

    # Sensor locks narrow (or widen) the breakup-state uncertainty both engines run with
    fused = fuse_uncertainty(
        req.uncertainty_scale,
        req.sensors.model_dump() if req.sensors is not None else None,
    )
    u_eff = fused.effective_scale

    # The surrogate is heading- and location-invariant, so it serves every scenario and any
    # dropped pin, as long as the inputs (e.g. live winds) are inside its calibrated range.
    is_reentry = scenario.summary.event_type == "reentry"
    reentry_window = (
        build_reentry_window(scenario, lead_min, req.breakup_alt_km)
        if is_reentry
        else None
    )
    if reentry_window is not None and tracked_entry is not None:
        t0 = tracked_entry.reentry_utc - timedelta(minutes=reentry_window.nominal_min)
        reentry_window = reentry_window.model_copy(update={"opens_utc": t0.isoformat()})
    # Re-plan on the breakup actually seen (here: on time, at the nominal point). The new
    # plan takes over at the first 2-min slot after it is detected.
    replan_at: int | None = None
    forecast_slices = None
    if reentry_window is not None and req.replan_on_breakup and reentry_window.half_width_min > 0:
        seen_min = reentry_window.nominal_min + OBSERVED_OFFSET_S / 60.0
        replan_at = int(math.ceil((seen_min + DETECTION_LATENCY_MIN) / 2.0) * 2)
        reentry_window = reentry_window.model_copy(
            update={"observed_breakup_min": round(seen_min, 2), "replan_min": float(replan_at)}
        )
    engine_note: str | None = None
    use_surrogate = False
    if req.engine == "surrogate" and is_reentry:
        # Trained on launch breakups at a known time; an orbital reentry with a timing
        # window is outside what its coverage was measured on
        engine_note = "Ran Monte Carlo: the ML model covers launch breakups, not orbital reentries"
    elif req.engine == "surrogate":
        reason = surrogate_engine.out_of_domain(
            scenario.summary,
            wind_profile,
            req.wind_speed_multiplier,
            req.wind_dir_offset_deg,
            req.breakup_alt_km,
            u_eff,
        )
        use_surrogate = reason is None
        if reason is not None:
            engine_note = f"Ran Monte Carlo: {reason}"

    mc_frags = min(req.num_fragments, 1800) if is_custom else req.num_fragments
    if use_surrogate:
        # The surrogate predicts its reference Monte Carlo's fragment counts
        plan_fragments = surrogate_engine.reference_fragments
        (
            slices,
            static_poly,
            static_area_km2,
            particle_frames,
            ml_ms,
            mc_baseline_ms,
            coverage_pct,
            mean_margin_km,
            fragment_events,
            footprint,
        ) = surrogate_engine.predict(
            scenario=scenario,
            wind_profile=wind_profile,
            wind_speed_multiplier=req.wind_speed_multiplier,
            wind_dir_offset_deg=req.wind_dir_offset_deg,
            breakup_alt_km=req.breakup_alt_km,
            uncertainty_scale=u_eff,
            risk_threshold_pc=req.risk_threshold_pc,
        )
        speedup = round(mc_baseline_ms / max(0.5, ml_ms), 1)
        engine_metrics = EngineMetrics(
            engine_used="surrogate",
            compute_time_ms=ml_ms,
            monte_carlo_baseline_ms=mc_baseline_ms,
            speedup_factor=speedup,
            conformal_coverage_pct=coverage_pct,
            conformal_margin_km=mean_margin_km,
            wind_source=wind_source,
            flight_source=flight_source,
            risk_threshold_pc=req.risk_threshold_pc,
        )
    else:
        # Thread CPU time: same clock as the surrogate and its baseline (app/ml_surrogate.py)
        t0 = time.thread_time()
        plan_fragments = mc_frags
        phys = run_monte_carlo_dispersion(
            scenario=scenario,
            wind_profile=wind_profile,
            wind_speed_multiplier=req.wind_speed_multiplier,
            wind_dir_offset_deg=req.wind_dir_offset_deg,
            breakup_alt_km=req.breakup_alt_km,
            uncertainty_scale=u_eff,
            num_fragments=mc_frags,
            release_window_min=reentry_window.half_width_min if reentry_window else 0.0,
        )
        if is_reentry:
            # Too sparse for per-slot volumes: close stretches of the static footprint,
            # band by band, while debris is over them
            _, static_poly, static_area_km2 = build_4d_hazard_slices(
                phys,
                uncertainty_scale=u_eff,
                risk_threshold_pc=req.risk_threshold_pc,
            )
            margin_km = round(STATIC_BUFFER_KM * u_eff, 2)
            slices = track_segment_closures(
                phys, static_poly, scenario.summary.heading_deg, margin_km, uncertainty_scale=u_eff
            )
            mc_coverage_pct = None
            if replan_at is not None:
                # Once the breakup is seen, its time and place are known: re-run the debris
                # from it and re-issue the closures from the next slot on
                observed = run_monte_carlo_dispersion(
                    scenario=scenario,
                    wind_profile=wind_profile,
                    wind_speed_multiplier=req.wind_speed_multiplier,
                    wind_dir_offset_deg=req.wind_dir_offset_deg,
                    breakup_alt_km=req.breakup_alt_km,
                    uncertainty_scale=u_eff,
                    num_fragments=mc_frags,
                    release_window_min=reentry_window.half_width_min,
                    observed_offset_s=OBSERVED_OFFSET_S,
                )
                _, observed_static, _ = build_4d_hazard_slices(
                    observed, uncertainty_scale=u_eff, risk_threshold_pc=req.risk_threshold_pc
                )
                observed_slices = track_segment_closures(
                    observed, observed_static, scenario.summary.heading_deg, margin_km, uncertainty_scale=u_eff,
                    pad_slots=OBSERVED_PAD_SLOTS,
                )
                forecast_slices = slices
                slices = [sl for sl in forecast_slices if sl.time_min < replan_at] + [
                    sl for sl in observed_slices if sl.time_min >= replan_at
                ]
        else:
            # Margins calibrated against independent runs (scripts/calibrate_mc_margin.py)
            margin_by_band, mc_coverage_pct = mc_margins(
                margin_regime(scenario.summary), scenario.summary.scenario_id
            )
            slices, static_poly, static_area_km2 = build_4d_hazard_slices(
                phys,
                uncertainty_scale=u_eff,
                risk_threshold_pc=req.risk_threshold_pc,
                margin_km_by_band=margin_by_band,
            )
            margin_km = round(
                float(np.mean(margin_by_band))
                * u_eff
                * risk_threshold_margin_multiplier(req.risk_threshold_pc),
                2,
            )
        mc_ms = round((time.thread_time() - t0) * 1000.0, 1)
        particle_frames = phys.particle_frames
        fragment_events = phys.fragment_events
        footprint = phys.footprint
        engine_metrics = EngineMetrics(
            engine_used="monte_carlo",
            compute_time_ms=mc_ms,
            monte_carlo_baseline_ms=mc_ms,
            speedup_factor=1.0,
            conformal_coverage_pct=mc_coverage_pct,
            conformal_margin_km=margin_km,
            wind_source=wind_source,
            flight_source=flight_source,
            risk_threshold_pc=req.risk_threshold_pc,
        )

    engine_metrics = engine_metrics.model_copy(
        update={
            "sensor_sigma_km": round(fused.sigma_km, 3) if req.sensors is not None else None,
            "effective_uncertainty_scale": round(u_eff, 3),
            "uncertainty_capped": fused.capped,
            "engine_note": engine_note,
        }
    )

    slices = extend_band_holds(slices, req.band_hold_extra_min)
    reopen_schedule = compute_band_reopen_schedule(slices)
    flights, economics = evaluate_traffic_and_economics(
        scenario=scenario,
        slices=slices,
        static_polygon_lonlat=static_poly,
        static_area_km2=static_area_km2,
        flights_override=flights_override,
        risk_threshold_pc=req.risk_threshold_pc,
        # A reentry forecast is made lead_min before the predicted reentry, which is
        # half a window after T+0
        plan_lead_min=(
            reentry_window.lead_min - reentry_window.half_width_min if reentry_window else 0.0
        ),
        replan=(float(replan_at), forecast_slices) if forecast_slices is not None else None,
    )
    rocket_traj = build_rocket_trajectory(scenario, req.breakup_alt_km)

    sim = SimulationResponse(
        scenario=scenario.summary,
        breakup_alt_km=req.breakup_alt_km,
        static_closure_polygon=static_poly,
        rocket_trajectory=rocket_traj,
        ascent=build_ascent(scenario, req.breakup_alt_km),
        debris_footprint=footprint,
        hazard_slices=slices,
        band_reopen_schedule=reopen_schedule,
        debris_frames=particle_frames,
        fragment_events=fragment_events,
        flights=flights,
        economics=economics,
        engine_metrics=engine_metrics,
        wind_profile=wind_profile,
        reentry_window=reentry_window,
    )
    ctx = PlanContext(
        scenario=scenario,
        wind_profile=wind_profile,
        wind_speed_multiplier=req.wind_speed_multiplier,
        wind_dir_offset_deg=req.wind_dir_offset_deg,
        breakup_alt_km=req.breakup_alt_km,
        uncertainty_scale=u_eff,
        plan_fragments=plan_fragments,
        release_window_min=reentry_window.half_width_min if reentry_window else 0.0,
        risk_threshold_pc=req.risk_threshold_pc,
        observed_offset_s=OBSERVED_OFFSET_S if forecast_slices is not None else None,
    )
    return sim, ctx


@app.get("/api/health")
def health() -> dict:
    return {
        "status": "ok",
        "surrogate_loaded": surrogate_engine.is_loaded,
        "scenarios": list(SCENARIOS.keys()),
    }


@app.get("/api/scenarios", response_model=list[ScenarioSummary])
def list_scenarios() -> list[ScenarioSummary]:
    return [s.summary for s in SCENARIOS.values()]


@app.post("/api/simulate", response_model=SimulationResponse)
def simulate(req: SimulationRequest) -> SimulationResponse:
    try:
        return _run_simulation(req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/safety-check", response_model=SafetyCheck)
def safety_check(req: SimulationRequest) -> SafetyCheck:
    """Replay the plan /api/simulate returns for this request against an independent run."""
    try:
        return _check(req)[1]
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/notam", response_model=NotamResponse)
def export_notam(req: SimulationRequest) -> NotamResponse:
    try:
        sim, check = _check(req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # Not cached: the NOTAM is stamped with the time it is issued
    return build_digital_notam(sim, check)


@app.get("/api/live-wind/{scenario_id}")
def get_live_wind(scenario_id: str) -> dict:
    try:
        layers, source = fetch_live_wind_profile(scenario_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {
        "scenario_id": scenario_id,
        "wind_source": source,
        "wind_profile": [WindLayer.model_validate(w).model_dump() for w in layers],
    }


@app.get("/api/live-flights/{scenario_id}")
def get_live_flights(scenario_id: str) -> dict:
    try:
        flights, source = fetch_live_opensky_flights(scenario_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {
        "scenario_id": scenario_id,
        "flight_source": source,
        "count": len(flights),
    }


@app.get("/api/global-planes", response_model=GlobalPlanesResponse)
def get_global_planes(
    limit: int = Query(3500, ge=100, le=10000),
    force_refresh: bool = False,
) -> dict:
    return global_traffic_cache.get_global_planes(limit=limit, force_refresh=force_refresh)


@app.get("/api/space/live", response_model=SpaceCatalogResponse)
def get_live_space_catalog(force_refresh: bool = False) -> dict:
    return space_catalog_cache.get_catalog(force_refresh=force_refresh)


@app.get("/api/orbital-breakup", response_model=OrbitalBreakupResponse)
def get_orbital_breakup(
    event: str = Query("asat"),
    alt_km: float = Query(480.0, ge=300.0, le=1000.0),
) -> dict:
    """A breakup in orbit now: its tracked fragments, how the cloud spreads and decays, and the
    first pieces to come down (plannable as tracked reentries)."""
    if event not in BREAKUP_EVENTS:
        raise HTTPException(status_code=400, detail=f"Unknown breakup event: {event}")
    return breakup_service.run(event, alt_km)


@app.get("/api/conjunctions", response_model=ConjunctionsResponse)
def get_conjunctions(
    breakup_event: str | None = Query(None),
    breakup_alt_km: float | None = Query(None, ge=300.0, le=1000.0),
) -> dict:
    """Close approaches in the next 24 h between tracked objects (SGP4 on the SatNOGS feed),
    and a breakup's fragments if one is given, with collision probability and avoidance burns."""
    if breakup_event is not None and breakup_event not in BREAKUP_EVENTS:
        raise HTTPException(status_code=400, detail=f"Unknown breakup event: {breakup_event}")
    return conjunction_service.run(breakup_event, breakup_alt_km)


@app.get("/api/reentry/watchlist", response_model=WatchlistResponse)
def get_reentry_watchlist() -> dict:
    """Tracked objects in decaying orbits and their estimated reentries (app/reentry_watch.py)."""
    return reentry_watch.snapshot()


@app.get("/api/reentry/watchlist/{norad_id}/track", response_model=WatchTrackResponse)
def get_reentry_track(norad_id: int) -> dict:
    """The ground track the object flies during its reentry window."""
    entry = _tracked_entry(norad_id)
    if entry is None:
        raise HTTPException(status_code=404, detail=f"NORAD {norad_id} is not on the watchlist")
    return {
        "norad_id": norad_id,
        "window_half_min": round(entry.half_window_s / 60.0, 1),
        "points": window_track(entry),
        "nominal_lonlat": [round(entry.nominal_lon, 4), round(entry.nominal_lat, 4)],
    }


@app.get("/api/surrogate/validation", response_model=SurrogateValidationResponse)
def get_surrogate_validation() -> dict:
    return surrogate_engine.get_validation_summary()


def _make_zero_terrarium_png() -> bytes:
    """Create a valid 1x1 RGB PNG encoding 0 m elevation in Terrarium format (128, 0, 0)."""
    def _chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    raw_scanline = b"\x00\x80\x00\x00"  # filter=0, R=128, G=0, B=0
    idat = zlib.compress(raw_scanline)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


_NEUTRAL_TERRARIUM_PNG = _make_zero_terrarium_png()
_TERRAIN_CACHE: OrderedDict[tuple[int, int, int], bytes] = OrderedDict()
_TERRAIN_CACHE_MAX = 600
_TERRAIN_HTTP_CLIENT: httpx.AsyncClient | None = None


def _get_terrain_client() -> httpx.AsyncClient:
    global _TERRAIN_HTTP_CLIENT
    if _TERRAIN_HTTP_CLIENT is None:
        _TERRAIN_HTTP_CLIENT = httpx.AsyncClient(timeout=6.0)
    return _TERRAIN_HTTP_CLIENT


def _clamp_sea_level_terrarium(png_bytes: bytes) -> bytes:
    """Clamp underwater ocean bathymetry (< 0 m) to exact sea level (128, 0, 0) so oceans stay flat."""
    img = Image.open(io.BytesIO(png_bytes)).convert("RGB")
    arr = np.asarray(img, dtype=np.uint8).copy()
    underwater = arr[:, :, 0] < 128
    if np.any(underwater):
        arr[underwater] = (128, 0, 0)
    out = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(out, format="PNG", compress_level=1)
    return out.getvalue()


@app.get("/api/terrain/{z}/{x}/{y}.png")
async def get_terrain_tile(z: int, x: int, y: int) -> Response:
    if z < 0 or z > 14:
        raise HTTPException(status_code=400, detail="Zoom level out of range (0-14)")
    limit = 1 << z
    if x < 0 or x >= limit or y < 0 or y >= limit:
        raise HTTPException(status_code=400, detail="Tile coordinates out of range")

    key = (z, x, y)
    cached = _TERRAIN_CACHE.get(key)
    if cached is not None:
        _TERRAIN_CACHE.move_to_end(key)
        return Response(
            content=cached,
            media_type="image/png",
            headers={
                "Cache-Control": "public, max-age=86400",
                "Access-Control-Allow-Origin": "*",
            },
        )

    url = f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
    try:
        client = _get_terrain_client()
        resp = await client.get(url)
        if resp.status_code == 200 and resp.content:
            # Decoding and re-encoding a 256 px PNG takes milliseconds of CPU: off the event
            # loop, so the tiles of one view (dozens at once) don't hold up every other request
            data = await anyio.to_thread.run_sync(_clamp_sea_level_terrarium, resp.content)
            _TERRAIN_CACHE[key] = data
            if len(_TERRAIN_CACHE) > _TERRAIN_CACHE_MAX:
                _TERRAIN_CACHE.popitem(last=False)
            return Response(
                content=data,
                media_type="image/png",
                headers={
                    "Cache-Control": "public, max-age=86400",
                    "Access-Control-Allow-Origin": "*",
                },
            )
    except Exception:
        pass

    return Response(
        content=_NEUTRAL_TERRARIUM_PNG,
        media_type="image/png",
        headers={
            "Cache-Control": "public, max-age=60",
            "Access-Control-Allow-Origin": "*",
        },
    )
