from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field


class SensorLocks(BaseModel):
    """Which tracking sensors currently hold the vehicle (see app/sensors.py)."""

    operator_telemetry: bool = True
    primary_radar: bool = True
    space_ir: bool = True


class SimulationRequest(BaseModel):
    scenario_id: Literal[
        "caribbean_breakup",
        "starship_flight7",
        "starship_flight8",
        "iberian_reentry",
        "cape_canaveral_abort",
        "custom_global",
        "tracked_reentry",
    ] = "caribbean_breakup"
    engine: Literal["surrogate", "monte_carlo"] = "surrogate"
    wind_speed_multiplier: float = Field(1.0, ge=0.4, le=2.2)
    wind_dir_offset_deg: float = Field(0.0, ge=-60.0, le=60.0)
    # Omitted: the scenario's own breakup altitude (scenarios.py), as the UI uses. Up to 150 km:
    # the Flight 8 replay breaks up at 131 km, past the top of its climb
    breakup_alt_km: float | None = Field(None, ge=45.0, le=150.0)
    uncertainty_scale: float = Field(1.0, ge=0.8, le=2.5)
    risk_threshold_pc: float = Field(1e-7, ge=1e-9, le=1e-5)
    use_live_wind: bool = False
    use_live_flights: bool = False
    num_fragments: int = Field(2400, ge=500, le=5000)
    custom_breakup_lat: float | None = Field(None, ge=-70.0, le=70.0)
    custom_breakup_lon: float | None = Field(None, ge=-180.0, le=180.0)
    custom_heading_deg: float | None = Field(None, ge=0.0, le=360.0)
    # Omitted: uncertainty_scale is used as given. Present: fused into it (app/sensors.py).
    sensors: SensorLocks | None = None
    # Reentry scenarios only: how long before the predicted reentry the plan is made.
    # The reentry window is +/- REENTRY_WINDOW_FRACTION of it (0 = breakup already observed).
    reentry_lead_min: float = Field(15.0, ge=0.0, le=30.0)
    # Re-issue a reentry plan once the breakup is seen, instead of keeping the forecast plan
    replan_on_breakup: bool = True
    # The ANSP held these bands closed past their reopening, by this many minutes each
    # (band_id -> minutes, the UI's "Hold 10 min"): the plan keeps their last volumes closed
    band_hold_extra_min: dict[str, int] = Field(default_factory=dict)
    # tracked_reentry only: the watchlist object (NORAD id) whose final pass is planned
    tracked_norad_id: int | None = None


class WindLayer(BaseModel):
    alt_m: float
    u_ms: float
    v_ms: float
    speed_kt: float
    dir_deg: float


class HazardSlice(BaseModel):
    time_min: int
    band_id: str
    band_label: str
    lower_fl: int
    upper_fl: int
    lower_m: float
    upper_m: float
    polygon_lonlat: list[list[float]]
    area_km2: float
    active_fragments: int
    # Pc for one minute flown inside the slice, and at its polygon edge (see app/risk.py)
    peak_risk_pc: float
    boundary_risk_pc: float = 0.0
    conformal_margin_km: float
    # Kept closed by an ANSP hold past the debris (no fragments in it, Pc 0)
    held: bool = False


class BandReopenInfo(BaseModel):
    band_id: str
    band_label: str
    lower_fl: int
    upper_fl: int
    first_active_min: int | None
    reopen_min: int
    closed_duration_min: int
    peak_area_km2: float


class DebrisParticleFrame(BaseModel):
    time_min: int
    # Each point: [lon, lat, alt_m, mass_class_int, speed_ms, fragment_index, mass_kg]; the
    # index is the same fragment in every frame
    points: list[list[float]]


class FragmentEvent(BaseModel):
    """How one drawn fragment ends: it burns up in the air or reaches the surface."""

    kind: Literal["burnup", "impact"]
    time_min: float
    lon: float
    lat: float
    alt_m: float
    mass_class: int
    speed_ms: float
    # Burn-ups only: its flight from breakup to burn-up, points [lon, lat, alt_m, time_min]
    path: list[list[float]] = Field(default_factory=list)


class DebrisFootprint(BaseModel):
    """Where surviving fragments reach the surface: every simulated fragment, not only the
    ones drawn in the air."""

    fragments: int  # surviving fragments simulated
    # [lon, lat, time_min, mass_class] for each that lands within the hour, in time order
    impacts: list[list[float]]


class FlightPathResult(BaseModel):
    callsign: str
    airline: str
    aircraft_type: str
    origin: str
    destination: str
    cruise_fl: int
    static_status: Literal["CLEAR", "BLOCKED"]
    daos_status: Literal["CLEAR", "REROUTED", "HELD"]
    reroute_type: Literal["NONE", "VERTICAL_STEP", "SPEED_SHIFT", "LATERAL_DETOUR", "HOLD_RELEASE"]
    reroute_note: str
    delay_saved_min: float
    fuel_saved_kg: float
    cost_saved_usd: float
    # Each waypoint: [lon, lat, alt_m, time_min]
    original_path_4d: list[list[float]]
    daos_path_4d: list[list[float]]
    max_risk_pc: float
    unmitigated_risk_pc: float = 0.0
    # The 4D-DAOS decision against the filed route: what it costs (delay, fuel, both priced),
    # and why it was needed: the stretches of the filed route inside the closures in force
    # (conflict_inside) or, if it never enters one, those carrying most of its risk near one
    reroute_delay_min: float = 0.0
    reroute_fuel_kg: float = 0.0
    reroute_cost_usd: float = 0.0
    conflict_paths_4d: list[list[list[float]]] = Field(default_factory=list)
    conflict_inside: bool = False


class EconomicsSummary(BaseModel):
    total_flights: int
    static_blocked_flights: int
    daos_clear_flights: int
    daos_rerouted_flights: int
    daos_held_flights: int
    flights_kept_operational: int
    static_area_km2: float
    daos_peak_area_km2: float
    daos_avg_area_km2: float
    volume_hours_static: float
    volume_hours_daos: float
    volume_hours_saved_pct: float
    delay_minutes_saved: float
    fuel_saved_kg: float
    fuel_cost_saved_usd: float
    co2_saved_kg: float
    total_economic_savings_usd: float
    max_aircraft_risk_pc: float
    # Flights whose computed 4D-DAOS path Pc is at or above the selected threshold
    risk_violations: int = 0
    risk_compliant: bool = True


class EngineMetrics(BaseModel):
    engine_used: Literal["surrogate", "monte_carlo"]
    compute_time_ms: float
    monte_carlo_baseline_ms: float
    speedup_factor: float
    # Held-out coverage of the conformal margin; None for the reference Monte Carlo engine,
    # which has no surrogate error to cover
    conformal_coverage_pct: float | None
    conformal_margin_km: float
    wind_source: str
    flight_source: str = "scripted-flights"
    risk_threshold_pc: float = 1e-7
    # Sensor fusion: fused breakup-position 1-sigma, and the uncertainty scale both engines
    # actually ran with (requested scale x sensor factor, limited to the modelled range)
    sensor_sigma_km: float | None = None
    effective_uncertainty_scale: float = 1.0
    uncertainty_capped: bool = False
    # Why the requested engine was not used, if it wasn't (e.g. outside the surrogate's range)
    engine_note: str | None = None


class MapViewConfig(BaseModel):
    latitude: float
    longitude: float
    zoom: float
    pitch: float
    bearing: float


class LaunchSite(BaseModel):
    name: str
    lat: float
    lon: float


class ScenarioSummary(BaseModel):
    scenario_id: Literal[
        "caribbean_breakup",
        "starship_flight7",
        "starship_flight8",
        "iberian_reentry",
        "cape_canaveral_abort",
        "custom_global",
        "tracked_reentry",
    ]
    name: str
    subtitle: str
    fir_codes: str
    breakup_lat: float
    breakup_lon: float
    default_breakup_alt_km: float
    heading_deg: float
    initial_speed_ms: float
    initial_vz_ms: float
    map_view: MapViewConfig
    # launch_anomaly: breakup at a known time and place (telemetry sees it happen).
    # reentry: an object decaying from orbit, whose reentry time is only known to a window.
    event_type: Literal["launch_anomaly", "reentry"] = "launch_anomaly"
    # Launch anomalies: the pad the vehicle climbed from, if the scenario has one
    launch_site: LaunchSite | None = None


class ReentryWindow(BaseModel):
    """When and where an uncontrolled reentry can break up, as planned for."""

    lead_min: float
    # Breakup time is nominal +/- half_width_min; T+0 is the earliest possible breakup
    half_width_min: float
    opens_min: float
    nominal_min: float
    closes_min: float
    # Tracked objects only: T+0 as a clock time, from the nominal reentry time
    opens_utc: str | None = None
    # Breakup point is nominal +/- along_track_km along the ground track (half_width_min
    # at the vehicle's ground speed)
    along_track_km: float
    ground_speed_kms: float
    # Possible breakup points: [earliest, nominal, latest] as [lon, lat, alt_m]
    track_lonlat: list[list[float]]
    # Re-plan once the breakup is seen: when it happened and when the new plan takes over
    # (the next 2-min slot after detection), and how big the forecast plan's static closure was
    observed_breakup_min: float | None = None
    replan_min: float | None = None


class AscentPath(BaseModel):
    """The climb from liftoff to the breakup, for launch anomalies. Illustrative: a smooth
    gravity-turn shape that ends at the breakup with the vehicle's speed, heading and
    descent rate there, not a flown trajectory."""

    launch_site: str | None = None  # None: no pad in the scenario, the climb starts up-track
    duration_s: float
    # [lon, lat, alt_m, t_s, speed_ms]; t_s runs from -duration_s (liftoff) to 0 (breakup)
    points: list[list[float]]


class SimulationResponse(BaseModel):
    scenario: ScenarioSummary
    static_closure_polygon: list[list[float]]
    rocket_trajectory: list[list[float]] = Field(default_factory=list)
    hazard_slices: list[HazardSlice]
    band_reopen_schedule: list[BandReopenInfo]
    debris_frames: list[DebrisParticleFrame]
    fragment_events: list[FragmentEvent] = Field(default_factory=list)
    flights: list[FlightPathResult]
    economics: EconomicsSummary
    engine_metrics: EngineMetrics
    wind_profile: list[WindLayer]
    reentry_window: ReentryWindow | None = None
    ascent: AscentPath | None = None
    debris_footprint: DebrisFootprint | None = None
    # The breakup altitude the plan was built for (the scenario's own when the request left it out)
    breakup_alt_km: float | None = None


class PlanSafety(BaseModel):
    """One airspace plan replayed against the independent debris run."""

    plan: Literal["do_nothing", "static", "dynamic"]
    flights_flying: int  # flights in the air during the hour under this plan
    max_pc: float  # highest per-flight impact probability, re-scored on the independent run
    flights_over_target: int
    expected_hits: float  # expected aircraft impacts, summed over all flights
    flights_within_separation: int  # flights a hazardous fragment came within 5 NM / 1,000 ft of
    closest_km: float | None  # closest hazardous fragment within 1,000 ft vertically, any flight


class NearMiss(BaseModel):
    """A filed route that a hazardous fragment of the independent run came within
    separation of (5 NM horizontally, 1,000 ft vertically): what the plan avoids."""

    callsign: str
    time_min: float
    miss_km: float  # horizontal distance to the fragment
    # The aircraft on its filed route at that moment, and the fragment
    lon: float
    lat: float
    alt_m: float
    debris_lon: float
    debris_lat: float
    debris_alt_m: float
    plan_status: Literal["CLEAR", "REROUTED", "HELD"]
    # Closest hazardous fragment within 1,000 ft on the route flown under the 4D plan;
    # None when none came that close all hour
    plan_closest_km: float | None


class SafetyCheck(BaseModel):
    """Independent check of a plan: a new, larger Monte Carlo run the plan never saw."""

    plan_fragments: int
    check_fragments: int
    sample_interval_s: float
    fragment_samples: int  # hazardous fragment positions in FL bands that were checked
    contained_pct: float  # of those, inside the 4D volume in force for their slot and band
    static_contained_pct: float  # inside the static closure
    containment_target_pct: float
    plans: list[PlanSafety]
    worst_callsign: str | None
    worst_planned_pc: float
    worst_check_pc: float
    risk_threshold_pc: float
    passed: bool
    compute_ms: float
    # Filed routes inside separation of debris, closest first
    near_misses: list[NearMiss] = Field(default_factory=list)


class NotamResponse(BaseModel):
    notam_text: str
    aixm_geojson: dict


class GlobalPlanesResponse(BaseModel):
    source: str
    timestamp_utc: str
    total_airborne: int
    returned_count: int
    planes: list[list]


class SpaceObjectRecord(BaseModel):
    id: str
    norad_id: int
    name: str
    kind: Literal["station", "satellite", "constellation", "debris"]
    alt_km: float
    inclination_deg: float
    raan_deg: float
    phase0_deg: float
    period_min: float
    velocity_kms: float
    operator: str
    risk_note: str
    show_orbit_ring: bool = False


class SpaceCatalogResponse(BaseModel):
    source: str
    timestamp_utc: str
    count: int
    objects: list[SpaceObjectRecord]


class BandQuantileMetric(BaseModel):
    band_id: str
    band_label: str
    conformal_q_km: float


class CalibrationCurvePoint(BaseModel):
    nominal_pct: float
    empirical_pct: float


class SurrogateValidationResponse(BaseModel):
    is_loaded: bool
    empirical_coverage_pct: float
    target_coverage_pct: float
    mc_baseline_ms: float
    trained_scenarios: list[str]
    band_quantiles_km: list[BandQuantileMetric]
    calibration_curve: list[CalibrationCurvePoint]
    # Active 4D slices in the held-out test runs that coverage was measured on
    n_test_slices: int = 0


class WatchlistEntry(BaseModel):
    """A tracked object in a decaying orbit and its estimated reentry (app/reentry_watch.py)."""

    norad_id: int
    name: str
    kind: Literal["satellite", "unidentified", "rocket_body", "debris"]
    epoch_utc: str
    elements_age_h: float
    perigee_km: float
    apogee_km: float
    inclination_deg: float
    decay_km_per_day: float
    # Nominal reentry (80 km) and the +/- window around it
    reentry_utc: str
    window_half_h: float
    hours_to_reentry: float
    status: Literal["upcoming", "in_window", "likely_down"]
    # Where the nominal final pass breaks up, and its ground-track direction there
    nominal_lat: float
    nominal_lon: float
    heading_deg: float
    # Inside the latitudes the planner handles
    plannable: bool


class WatchlistResponse(BaseModel):
    source: str
    fetched_utc: str | None
    generated_utc: str
    screened_count: int
    # Objects whose window closed more than a few days ago
    passed_count: int
    entries: list[WatchlistEntry]


class BreakupFragment(BaseModel):
    """One tracked fragment of an orbital breakup (app/orbital_breakup.py)."""

    id: int
    size_cm: float
    area_to_mass: float
    dv_ms: float
    # Inclination, and node, argument of perigee and mean anomaly at the breakup (radians)
    inc: float
    raan0: float
    argp0: float
    m0: float
    # Semi-major axis (km) and eccentricity at each of key_times_h
    a_km: list[float]
    e: list[float]
    # Hours after the breakup it comes down; None if it stays up past the horizon
    decay_h: float | None


class BreakupReentry(BaseModel):
    id: int
    name: str
    size_cm: float
    reentry_utc: str
    hours_after_breakup: float
    window_half_h: float
    nominal_lat: float
    nominal_lon: float
    plannable: bool


class OrbitalBreakupResponse(BaseModel):
    event: str
    label: str
    description: str
    kind: Literal["collision", "explosion"]
    parent_mass_kg: float
    projectile_mass_kg: float
    alt_km: float
    inclination_deg: float
    epoch_utc: str
    breakup_lat: float
    breakup_lon: float
    # The parent's node at the breakup (deg) and where along its orbit it broke up
    parent_raan_deg: float
    parent_u_deg: float
    fragment_count: int
    escaped_count: int
    min_size_cm: float
    median_dv_ms: float
    p90_dv_ms: float
    median_area_to_mass: float
    perigee_range_km: list[float]
    apogee_range_km: list[float]
    down_within_day: int
    down_within_month: int
    down_within_year: int
    key_times_h: list[float]
    fragments: list[BreakupFragment]
    # [hours after breakup, fragments still in orbit]
    in_orbit: list[list[float]]
    first_reentries: list[BreakupReentry]


class WatchTrackResponse(BaseModel):
    norad_id: int
    window_half_min: float
    # Ground track flown during the window: [lon, lat, minutes from nominal reentry]
    points: list[list[float]]
    nominal_lonlat: list[float]


class ConjunctionObject(BaseModel):
    norad_id: int
    name: str
    kind: Literal["satellite", "unidentified", "rocket_body", "debris", "fragment"]
    # Assumed radius for the hard body (m)
    radius_m: float
    # Age of its elements at the close approach (days); sets its position uncertainty
    element_age_days: float


class ConjunctionBurn(BaseModel):
    """An along-track burn by the primary this many of its orbits before the close approach."""

    orbits: float
    lead_min: float
    # False when the close approach is sooner than the lead
    available: bool
    # Where 1 m/s moves the primary at closest approach, in the encounter plane (km)
    shift_km_per_ms: list[float]
    # Probability and miss distance for each dv in dv_grid_ms
    pc: list[float]
    miss_km: list[float]


class ConjunctionEncounter(BaseModel):
    # Miss vector (km) and combined position covariance (km^2) in the encounter plane
    miss: list[float]
    cov: list[list[float]]


class Conjunction(BaseModel):
    """A close approach in the screening window (app/conjunctions.py)."""

    id: str
    # The primary is the object that would manoeuvre: a satellite over debris, then the larger
    primary: ConjunctionObject
    secondary: ConjunctionObject
    tca_utc: str
    hours_to_tca: float
    miss_km: float
    radial_km: float
    rel_speed_kms: float
    pc: float
    status: Literal["act", "watch", "low"]
    # Where the primary is at closest approach
    lat: float
    lon: float
    alt_km: float
    hbr_m: float
    # 1-sigma of the combined uncertainty along the encounter plane's principal axes (km)
    sigma_km: list[float]
    encounter: ConjunctionEncounter
    burns: list[ConjunctionBurn]
    # Both objects +/- 15 min around closest approach: [lon, lat, alt_km]
    track_primary: list[list[float]]
    track_secondary: list[list[float]]


class ConjunctionBreakup(BaseModel):
    event: str
    label: str
    alt_km: float


class ConjunctionsResponse(BaseModel):
    source: str
    fetched_utc: str | None
    start_utc: str
    window_hours: float
    step_s: float
    report_km: float
    screened_count: int
    fragment_count: int
    breakup: ConjunctionBreakup | None
    encounter_count: int
    act_count: int
    watch_count: int
    pc_act: float
    pc_watch: float
    dv_grid_ms: list[float]
    compute_s: float
    # The highest-probability close approaches, most likely first
    conjunctions: list[Conjunction]
