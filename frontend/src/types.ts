export type ScenarioId =
  | "caribbean_breakup"
  | "starship_flight7"
  | "starship_flight8"
  | "iberian_reentry"
  | "cape_canaveral_abort"
  | "custom_global"
  | "tracked_reentry";
export type EngineMode = "surrogate" | "monte_carlo";
export type ViewMode = "daos" | "static" | "compare";

/** Which tracking sensors hold the vehicle; fused into the dispersion uncertainty server-side */
export interface SensorLocks {
  operator_telemetry: boolean;
  primary_radar: boolean;
  space_ir: boolean;
}

export interface SimulationRequest {
  scenario_id: ScenarioId;
  engine: EngineMode;
  wind_speed_multiplier: number;
  wind_dir_offset_deg: number;
  breakup_alt_km: number;
  uncertainty_scale: number;
  risk_threshold_pc: number;
  use_live_wind: boolean;
  use_live_flights: boolean;
  num_fragments: number;
  custom_breakup_lat?: number;
  custom_breakup_lon?: number;
  custom_heading_deg?: number;
  sensors?: SensorLocks;
  /** Reentry scenarios: minutes before predicted reentry the plan is made (window = ±20%). */
  reentry_lead_min?: number;
  /** Re-issue a reentry plan once the breakup is seen. */
  replan_on_breakup?: boolean;
  /** tracked_reentry only: the watchlist object (NORAD id) whose final pass is planned */
  tracked_norad_id?: number;
  // The ANSP held these bands closed past their reopening, by this many minutes each
  band_hold_extra_min?: Record<string, number>;
}

export interface WindLayer {
  alt_m: number;
  u_ms: number;
  v_ms: number;
  speed_kt: number;
  dir_deg: number;
}

export interface HazardSlice {
  time_min: number;
  band_id: string;
  band_label: string;
  lower_fl: number;
  upper_fl: number;
  lower_m: number;
  upper_m: number;
  polygon_lonlat: number[][];
  area_km2: number;
  active_fragments: number;
  /** Pc for one minute flown inside the slice */
  peak_risk_pc: number;
  /** Pc for one minute flown at the slice's polygon edge */
  boundary_risk_pc: number;
  conformal_margin_km: number;
  // Kept closed by an ANSP hold past the debris (no fragments in it)
  held?: boolean;
}

export interface BandReopenInfo {
  band_id: string;
  band_label: string;
  lower_fl: number;
  upper_fl: number;
  first_active_min: number | null;
  reopen_min: number;
  closed_duration_min: number;
  peak_area_km2: number;
}

export interface DebrisParticleFrame {
  time_min: number;
  // [lon, lat, alt_m, mass_class_int, speed_ms, fragment_index, mass_kg]; the index is the same
  // piece in every frame; older responses stop after the class or the speed
  points: [number, number, number, number, number?, number?, number?][];
}

export interface FlightPathResult {
  callsign: string;
  airline: string;
  aircraft_type: string;
  origin: string;
  destination: string;
  cruise_fl: number;
  static_status: "CLEAR" | "BLOCKED";
  daos_status: "CLEAR" | "REROUTED" | "HELD";
  reroute_type: "NONE" | "VERTICAL_STEP" | "SPEED_SHIFT" | "LATERAL_DETOUR" | "HOLD_RELEASE";
  reroute_note: string;
  delay_saved_min: number;
  fuel_saved_kg: number;
  cost_saved_usd: number;
  // [lon, lat, alt_m, time_min]
  original_path_4d: [number, number, number, number][];
  daos_path_4d: [number, number, number, number][];
  max_risk_pc: number;
  unmitigated_risk_pc: number;
  /** The 4D-DAOS decision against the filed route: what it costs (missing from older responses) */
  reroute_delay_min?: number;
  reroute_fuel_kg?: number;
  reroute_cost_usd?: number;
  /** Why it was needed: stretches of the filed route inside the closures in force, or (if it
   * never enters one) those carrying most of its risk near one; [lon, lat, alt_m, time_min] */
  conflict_paths_4d?: [number, number, number, number][][];
  conflict_inside?: boolean;
}

export interface EconomicsSummary {
  total_flights: number;
  static_blocked_flights: number;
  daos_clear_flights: number;
  daos_rerouted_flights: number;
  daos_held_flights: number;
  flights_kept_operational: number;
  static_area_km2: number;
  daos_peak_area_km2: number;
  daos_avg_area_km2: number;
  volume_hours_static: number;
  volume_hours_daos: number;
  volume_hours_saved_pct: number;
  delay_minutes_saved: number;
  fuel_saved_kg: number;
  fuel_cost_saved_usd: number;
  co2_saved_kg: number;
  total_economic_savings_usd: number;
  max_aircraft_risk_pc: number;
  /** Flights whose computed 4D-DAOS path Pc is at or above the threshold */
  risk_violations: number;
  risk_compliant: boolean;
}

export interface EngineMetrics {
  engine_used: EngineMode;
  compute_time_ms: number;
  monte_carlo_baseline_ms: number;
  speedup_factor: number;
  /** Held-out coverage; null for the reference Monte Carlo engine */
  conformal_coverage_pct: number | null;
  conformal_margin_km: number;
  wind_source: string;
  flight_source: string;
  risk_threshold_pc: number;
  /** Fused breakup-position 1σ (km); null when no sensor state was sent */
  sensor_sigma_km: number | null;
  /** Uncertainty scale both engines ran with (requested × sensor factor, limited to 0.8–2.5) */
  effective_uncertainty_scale: number;
  uncertainty_capped: boolean;
  /** Why the requested engine wasn't used, if it wasn't */
  engine_note: string | null;
}

export interface MapViewConfig {
  latitude: number;
  longitude: number;
  zoom: number;
  pitch: number;
  bearing: number;
}

export interface ScenarioSummary {
  scenario_id: ScenarioId;
  name: string;
  subtitle: string;
  fir_codes: string;
  breakup_lat: number;
  breakup_lon: number;
  default_breakup_alt_km: number;
  heading_deg: number;
  initial_speed_ms: number;
  initial_vz_ms: number;
  map_view: MapViewConfig;
  event_type: "launch_anomaly" | "reentry";
  /** Launch anomalies: the pad the vehicle climbed from, if the scenario has one */
  launch_site?: { name: string; lat: number; lon: number } | null;
}

/** Where surviving fragments reach the surface: every simulated fragment, not only the drawn ones */
export interface DebrisFootprint {
  /** Surviving fragments simulated */
  fragments: number;
  /** [lon, lat, time_min, mass_class] for each that lands within the hour, in time order */
  impacts: [number, number, number, number][];
}

/** The climb from liftoff to the breakup (launch anomalies). Illustrative, not flown. */
export interface AscentPath {
  /** Null: the scenario has no pad, the climb starts up-track */
  launch_site: string | null;
  duration_s: number;
  /** [lon, lat, alt_m, t_s, speed_ms]; t_s runs from -duration_s (liftoff) to 0 (breakup) */
  points: [number, number, number, number, number][];
}

export interface ReentryWindow {
  lead_min: number;
  /** Breakup at nominal ± this; T+0 is the earliest possible breakup. */
  half_width_min: number;
  opens_min: number;
  nominal_min: number;
  closes_min: number;
  /** Breakup point is nominal ± this distance along the ground track. */
  along_track_km: number;
  ground_speed_kms: number;
  /** [earliest, nominal, latest] possible breakup points as [lon, lat, alt_m]. */
  track_lonlat: [number, number, number][];
  /** Re-plan on the breakup seen: when it broke up, and when the re-issued plan takes over. */
  observed_breakup_min: number | null;
  replan_min: number | null;
  /** Tracked objects only: T+0 as a clock time, from the nominal reentry time */
  opens_utc?: string | null;
}

/** A tracked object in a decaying orbit and its estimated reentry (backend app/reentry_watch.py) */
export interface WatchlistEntry {
  norad_id: number;
  name: string;
  kind: "satellite" | "unidentified" | "rocket_body" | "debris";
  epoch_utc: string;
  elements_age_h: number;
  perigee_km: number;
  apogee_km: number;
  inclination_deg: number;
  decay_km_per_day: number;
  /** Nominal reentry (80 km), ± window_half_h */
  reentry_utc: string;
  window_half_h: number;
  hours_to_reentry: number;
  status: "upcoming" | "in_window" | "likely_down";
  nominal_lat: number;
  nominal_lon: number;
  heading_deg: number;
  /** Nominal final pass inside the latitudes the planner handles */
  plannable: boolean;
}

export interface WatchlistResponse {
  source: string;
  fetched_utc: string | null;
  generated_utc: string;
  screened_count: number;
  passed_count: number;
  entries: WatchlistEntry[];
}

export interface WatchTrack {
  norad_id: number;
  window_half_min: number;
  /** Ground track flown during the window: [lon, lat, minutes from nominal reentry] */
  points: [number, number, number][];
  nominal_lonlat: [number, number];
}

/** How one drawn fragment ends: it burns up in the air or reaches the surface */
export interface FragmentEvent {
  kind: "burnup" | "impact";
  time_min: number;
  lon: number;
  lat: number;
  alt_m: number;
  mass_class: number;
  speed_ms: number;
  // Burn-ups only: its flight from breakup to burn-up, [lon, lat, alt_m, time_min]
  path: [number, number, number, number][];
}

export interface SimulationResponse {
  scenario: ScenarioSummary;
  static_closure_polygon: number[][];
  rocket_trajectory: [number, number, number][];
  hazard_slices: HazardSlice[];
  band_reopen_schedule: BandReopenInfo[];
  debris_frames: DebrisParticleFrame[];
  fragment_events?: FragmentEvent[];
  flights: FlightPathResult[];
  economics: EconomicsSummary;
  engine_metrics: EngineMetrics;
  wind_profile: WindLayer[];
  reentry_window: ReentryWindow | null;
  ascent?: AscentPath | null;
  debris_footprint?: DebrisFootprint | null;
  // The breakup altitude the plan was built for (the scenario's own when the request left it out)
  breakup_alt_km?: number | null;
}

export interface PlanSafety {
  plan: "do_nothing" | "static" | "dynamic";
  flights_flying: number;
  max_pc: number;
  flights_over_target: number;
  expected_hits: number;
  flights_within_separation: number;
  closest_km: number | null;
}

/** Independent check: the plan replayed on a new, larger Monte Carlo run it never saw */
/** A filed route that debris of the independent run came within 5 NM / 1,000 ft of */
export interface NearMiss {
  callsign: string;
  time_min: number;
  miss_km: number;
  lon: number;
  lat: number;
  alt_m: number;
  debris_lon: number;
  debris_lat: number;
  debris_alt_m: number;
  plan_status: "CLEAR" | "REROUTED" | "HELD";
  plan_closest_km: number | null;
}

export interface SafetyCheck {
  plan_fragments: number;
  check_fragments: number;
  sample_interval_s: number;
  fragment_samples: number;
  contained_pct: number;
  static_contained_pct: number;
  containment_target_pct: number;
  plans: PlanSafety[];
  worst_callsign: string | null;
  worst_planned_pc: number;
  worst_check_pc: number;
  risk_threshold_pc: number;
  passed: boolean;
  compute_ms: number;
  // Filed routes inside separation of debris, closest first
  near_misses?: NearMiss[];
}

export interface NotamResponse {
  notam_text: string;
  aixm_geojson: Record<string, unknown>;
}

// [callsign, country, lon, lat, alt_m, vel_ms, track_deg]
export type GlobalPlaneTuple = [string, string, number, number, number, number, number];

export interface GlobalPlanesResponse {
  source: string;
  timestamp_utc: string;
  total_airborne: number;
  returned_count: number;
  planes: GlobalPlaneTuple[];
}

export interface SpaceObjectApiRecord {
  id: string;
  norad_id: number;
  name: string;
  kind: "station" | "satellite" | "constellation" | "debris";
  alt_km: number;
  inclination_deg: number;
  raan_deg: number;
  phase0_deg: number;
  period_min: number;
  velocity_kms: number;
  operator: string;
  risk_note: string;
  show_orbit_ring?: boolean;
}

export interface SpaceCatalogResponse {
  source: string;
  timestamp_utc: string;
  count: number;
  objects: SpaceObjectApiRecord[];
}

export interface BandQuantileMetric {
  band_id: string;
  band_label: string;
  conformal_q_km: number;
}

export interface CalibrationCurvePoint {
  nominal_pct: number;
  empirical_pct: number;
}

export interface SurrogateValidationResponse {
  is_loaded: boolean;
  empirical_coverage_pct: number;
  target_coverage_pct: number;
  mc_baseline_ms: number;
  trained_scenarios: string[];
  band_quantiles_km: BandQuantileMetric[];
  calibration_curve: CalibrationCurvePoint[];
  /** Active slices in the held-out test runs that coverage was measured on */
  n_test_slices: number;
}

/** One tracked fragment of an orbital breakup (backend app/orbital_breakup.py) */
export interface BreakupFragment {
  id: number;
  size_cm: number;
  area_to_mass: number;
  dv_ms: number;
  /** Inclination, and node, argument of perigee and mean anomaly at the breakup (radians) */
  inc: number;
  raan0: number;
  argp0: number;
  m0: number;
  /** Semi-major axis (km) and eccentricity at each of key_times_h */
  a_km: number[];
  e: number[];
  /** Hours after the breakup it comes down; null if it stays up past the horizon */
  decay_h: number | null;
}

export interface BreakupReentry {
  id: number;
  name: string;
  size_cm: number;
  reentry_utc: string;
  hours_after_breakup: number;
  window_half_h: number;
  nominal_lat: number;
  nominal_lon: number;
  plannable: boolean;
}

export type BreakupEventKey = "asat" | "collision" | "explosion";

export interface OrbitalBreakup {
  event: BreakupEventKey;
  label: string;
  description: string;
  kind: "collision" | "explosion";
  parent_mass_kg: number;
  projectile_mass_kg: number;
  alt_km: number;
  inclination_deg: number;
  epoch_utc: string;
  breakup_lat: number;
  breakup_lon: number;
  parent_raan_deg: number;
  parent_u_deg: number;
  fragment_count: number;
  escaped_count: number;
  min_size_cm: number;
  median_dv_ms: number;
  p90_dv_ms: number;
  median_area_to_mass: number;
  perigee_range_km: number[];
  apogee_range_km: number[];
  down_within_day: number;
  down_within_month: number;
  down_within_year: number;
  key_times_h: number[];
  fragments: BreakupFragment[];
  /** [hours after breakup, fragments still in orbit] */
  in_orbit: [number, number][];
  first_reentries: BreakupReentry[];
}

/** Close approaches between tracked objects (backend app/conjunctions.py) */
export interface ConjunctionObject {
  norad_id: number;
  name: string;
  kind: "satellite" | "unidentified" | "rocket_body" | "debris" | "fragment";
  radius_m: number;
  element_age_days: number;
}

export interface ConjunctionBurn {
  orbits: number;
  lead_min: number;
  available: boolean;
  /** Where 1 m/s puts the primary at closest approach, in the encounter plane (km) */
  shift_km_per_ms: [number, number];
  /** Per dv in dv_grid_ms */
  pc: number[];
  miss_km: number[];
}

export type ConjunctionStatus = "act" | "watch" | "low";

export interface Conjunction {
  id: string;
  primary: ConjunctionObject;
  secondary: ConjunctionObject;
  tca_utc: string;
  hours_to_tca: number;
  miss_km: number;
  radial_km: number;
  rel_speed_kms: number;
  pc: number;
  status: ConjunctionStatus;
  lat: number;
  lon: number;
  alt_km: number;
  hbr_m: number;
  sigma_km: [number, number];
  encounter: { miss: [number, number]; cov: [[number, number], [number, number]] };
  burns: ConjunctionBurn[];
  /** [lon, lat, alt_km], +/- 15 min around closest approach */
  track_primary: [number, number, number][];
  track_secondary: [number, number, number][];
}

export interface ConjunctionsResponse {
  source: string;
  fetched_utc: string | null;
  start_utc: string;
  window_hours: number;
  step_s: number;
  report_km: number;
  screened_count: number;
  fragment_count: number;
  breakup: { event: string; label: string; alt_km: number } | null;
  encounter_count: number;
  act_count: number;
  watch_count: number;
  pc_act: number;
  pc_watch: number;
  dv_grid_ms: number[];
  compute_s: number;
  conjunctions: Conjunction[];
}
