import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BAND_ORDER, bandHex } from "./bandColors";
import {
  ChevronLeft,
  ChevronRight,
  PanelLeftOpen,
  PanelRightOpen,
  X,
} from "lucide-react";
import {
  fetchGlobalPlanes,
  fetchLiveSpaceCatalog,
  fetchConjunctions,
  fetchNotam,
  fetchOrbitalBreakup,
  fetchReentryWatchlist,
  fetchSurrogateValidation,
  fetchWatchTrack,
  runSafetyCheck,
  runSimulation,
} from "./api";
import { AnalyticsPanel, type SafetyState } from "./components/AnalyticsPanel";
import { closedShareAt } from "./closure";
import { cloudPositions, parentRing, prepareCloud, sliderToHours } from "./breakup";
import { CameraDock } from "./components/CameraDock";
import { ControlPanel, type ControlTab, type SpaceView } from "./components/ControlPanel";
import { HotkeysModal } from "./components/HotkeysModal";
import { MapViewport, type CameraCommand, type MapTheme } from "./components/MapViewport";
import { NotamModal } from "./components/NotamModal";
import { PlaybackBar } from "./components/PlaybackBar";
import { TopCommandBar } from "./components/TopCommandBar";
import { ValidationModal } from "./components/ValidationModal";
import { VerticalProfilePanel } from "./components/VerticalProfilePanel";
import { mapApiSpaceObjects, SPACE_CATALOG, type SpaceObject } from "./utils/spaceOrbits";
import { fmtOdds } from "./components/ConjunctionsTab";
import { fmtUtc } from "./components/WatchlistTab";
import { SpaceResultsPanel } from "./components/SpaceResultsPanel";
import { breakupFx, fxPlaybackRate } from "./utils/explosionFx";
import { prefersReducedMotion } from "./utils/motion";
import { nearMissPlaybackRate } from "./utils/nearMiss";
import { ascentRealSec } from "./utils/ascentFx";
import { hazardArea } from "./utils/hazardArea";
import { windAt } from "./utils/windFlow";
import { busiestBand, closedShare, spaceTimeCamera, spaceTimeData } from "./utils/spaceTime";
import { FAA_CLOSED_MIN, RECORD_SOURCE, recordCamera, recordComparison } from "./utils/flight7Record";
import { SIZE_HEX, sizeLabels } from "./utils/debrisSizeFx";
import type {
  BreakupEventKey,
  ConjunctionsResponse,
  GlobalPlaneTuple,
  MapViewConfig,
  NotamResponse,
  OrbitalBreakup,
  ScenarioId,
  SensorLocks,
  SimulationRequest,
  SimulationResponse,
  SurrogateValidationResponse,
  ViewMode,
  WatchlistResponse,
  WatchTrack,
} from "./types";

const ALL_SENSORS_LOCKED: SensorLocks = {
  operator_telemetry: true,
  primary_radar: true,
  space_ir: true,
};

const DEFAULT_REQUEST: SimulationRequest = {
  scenario_id: "caribbean_breakup",
  engine: "surrogate",
  wind_speed_multiplier: 1.0,
  wind_dir_offset_deg: 0.0,
  breakup_alt_km: 68.0,
  uncertainty_scale: 1.0,
  risk_threshold_pc: 1e-7,
  use_live_wind: false,
  use_live_flights: false,
  num_fragments: 2400,
  sensors: ALL_SENSORS_LOCKED,
  reentry_lead_min: 15,
  replan_on_breakup: true,
};

/** Default breakup altitude per scenario: launch breakups lower, orbital reentry ~78 km. */
const NO_HOLDS: Record<string, number> = {};

const DEFAULT_BREAKUP_ALT_KM: Record<string, number> = {
  caribbean_breakup: 68.0,
  // Flight 7's telemetry coasted to its flight termination (backend scenarios.py)
  starship_flight7: 76.8,
  // Flight 8's: past the top of its climb, 131 km
  starship_flight8: 131.1,
  cape_canaveral_abort: 62.0,
  iberian_reentry: 78.0,
  tracked_reentry: 78.0,
};

// Guided tour: the reentry story first (static closure, forecast plan, re-plan on the breakup
// seen, reopening, independent check), then a launch accident (the climb into the breakup, the
// winds drifting the debris, where it lands), then worse weather on the ML surrogate. Bodies
// read their numbers from the plan on screen, so they stay right when the model changes.
interface TourContext {
  sim: SimulationResponse | null;
  safety: SafetyState;
}
const fmtKm2 = (km2: number) => `${Math.round(km2).toLocaleString()} km²`;
/** "from 254° at 89 kt" for the wind at altM */
const fmtWind = (sim: SimulationResponse, altM: number) => {
  const { u, v } = windAt(sim.wind_profile, altM, 1, 0);
  const from = Math.round(((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360);
  return `from ${from}° at ${Math.round(Math.hypot(u, v) * 1.94384)} kt`;
};
const TOUR: { title: string; body: (c: TourContext) => string }[] = [
  {
    title: "Today: one static closure",
    body: ({ sim }) =>
      `An uncontrolled reentry over Iberia. A conventional NOTAM closes the whole possible debris footprint${
        sim ? `, ${fmtKm2(sim.economics.static_area_km2)},` : ""
      } from the surface to FL450 for the whole hour${
        sim ? `: ${sim.economics.static_blocked_flights} flights are blocked` : ""
      }.`,
  },
  {
    title: "Forecast: close only where debris can be",
    body: ({ sim }) => {
      const w = sim?.reentry_window;
      return `Predicted 15 min ahead, the breakup time is known to ±${w ? w.half_width_min : 3} min, so the debris can be anywhere along ±${
        w ? Math.round(w.along_track_km).toLocaleString() : "1,300"
      } km of track. The 4D plan cuts the footprint into 150 km stretches and closes each, band by band, only while debris may be crossing it.`;
    },
  },
  {
    title: "Breakup seen: re-plan",
    body: ({ sim }) => {
      const w = sim?.reentry_window;
      if (!sim || !w || w.replan_min === null) return "Once sensors see the breakup, the closures are re-issued from it.";
      return `Space-based infrared sees the breakup at T+${w.observed_breakup_min}. From T+${w.replan_min} the closures are re-issued from the breakup actually seen and shrink to where the debris is: ${Math.round(
        closedShareAt(sim, 6) * 100
      )}% of the static closure at T+6.`;
    },
  },
  {
    title: "Debris falls, airspace reopens",
    body: ({ sim }) =>
      `The debris falls through the cruise levels in minutes, so the upper bands reopen first (side profile below).${
        sim
          ? ` ${sim.economics.flights_kept_operational} of the ${sim.economics.static_blocked_flights} blocked flights keep flying: rerouted, climbed or briefly held.`
          : ""
      }`,
  },
  {
    title: "Checked on an independent run",
    body: ({ sim, safety }) => {
      const open = sim ? `${sim.economics.volume_hours_saved_pct}% of the static closure's airspace stays open. ` : "";
      const c = safety.check;
      if (!c) return `${open}Replaying the plan on a new Monte Carlo run…`;
      const dyn = c.plans.find((p) => p.plan === "dynamic");
      return `${open}Replayed on a new Monte Carlo run with ${c.check_fragments.toLocaleString()} fragments it never saw: ${
        c.passed
          ? `0 flights over the risk target, none within 5 NM of debris${dyn?.closest_km != null ? `, nearest debris ${Math.round(dyn.closest_km)} km` : ""}`
          : `${dyn?.flights_over_target ?? 0} flights over the target`
      }.`;
    },
  },
  {
    title: "Launch accidents too",
    body: ({ sim }) => {
      const a = sim?.ascent;
      const top = a?.points[a.points.length - 1];
      return `A booster climbs${a ? ` for ${Math.round(a.duration_s)} s` : ""} and breaks up over the Caribbean${
        top ? ` at ${Math.round(top[2] / 1000)} km and ${(top[4] / 1000).toFixed(1)} km/s` : ""
      }. Telemetry sees it happen, so the 4D plan is issued from T+0. Fragments glow white-hot and cool as drag slows them; the volumes grow in where they fall.`;
    },
  },
  {
    title: "Winds turn and strengthen with height",
    body: ({ sim }) =>
      `The blue streaks are the wind at each band's height, drawn 20× faster than it blows${
        sim?.wind_profile.length
          ? `: ${fmtWind(sim, 3000)} near FL100, ${fmtWind(sim, 12300)} at FL400`
          : ""
      }. That shear pushes the debris sideways as it falls through the bands, so each band's closure sits in a different place.`,
  },
  {
    title: "Where it lands: a hazard area for ships",
    body: ({ sim }) => {
      const fp = sim?.debris_footprint;
      const h = hazardArea(fp);
      if (!fp || !h) return "Every surviving fragment's touchdown builds the debris footprint, and a dashed outline marks the surface hazard area.";
      return `Every surviving fragment's touchdown builds the glowing footprint: ${fp.impacts.length.toLocaleString()} of ${fp.fragments.toLocaleString()} are down within the hour. The dashed outline is the surface hazard area for ships, where 99% come down: ${fmtKm2(
        Math.round(h.areaKm2 / 100) * 100
      )}, in force T+${Math.floor(h.fromMin)} to T+${Math.ceil(h.toMin)}.`;
    },
  },
  {
    title: "Worse weather, re-planned in milliseconds",
    body: ({ sim }) =>
      `The same launch breakup in worse conditions: winds 1.8×, uncertainty 1.9×, a 10⁻⁸ target. The ML surrogate re-plans in ${
        sim?.engine_metrics.engine_used === "surrogate" ? `${Math.round(sim.engine_metrics.compute_time_ms)} ms` : "milliseconds"
      }; the compare view shows the static box against the 4D volumes.`,
  },
];

/** The launch steps of the tour: the Caribbean breakup on Monte Carlo, whose hazard area is the
 * one to issue (the ML preview's is smaller) */
const TOUR_LAUNCH: Partial<SimulationRequest> = {
  scenario_id: "caribbean_breakup",
  custom_breakup_lat: undefined,
  custom_breakup_lon: undefined,
  engine: "monte_carlo",
  breakup_alt_km: 68.0,
};
const TOUR_CLIMB_STEP = 5;

const TOUR_REENTRY: Partial<SimulationRequest> = {
  scenario_id: "iberian_reentry",
  custom_breakup_lat: undefined,
  custom_breakup_lon: undefined,
  engine: "monte_carlo",
  breakup_alt_km: 78.0,
  reentry_lead_min: 15,
  replan_on_breakup: true,
};

/** The band colours, top band first, as drawn on the map and the charts (bandColors.ts). */
const BandRampLegend: React.FC<{ label: string }> = ({ label }) => (
  <span
    className="legend-item"
    title="4D closures by flight level: FL360–FL450 lightest, then FL280–FL360, FL180–FL280, and SFC–FL180 darkest"
  >
    <span className="legend-ramp">
      {BAND_ORDER.map((id) => (
        <span key={id} style={{ background: bandHex(id) }} />
      ))}
    </span>
    {label}
  </span>
);

export const App: React.FC = () => {
  const [request, setRequest] = useState<SimulationRequest>(DEFAULT_REQUEST);
  const [sim, setSim] = useState<SimulationResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<ViewMode>("daos");
  const [currentTimeMin, setCurrentTimeMin] = useState<number>(8.0);
  // Reduce motion on: the page opens paused (Space or the play button starts it)
  const [isPlaying, setIsPlaying] = useState<boolean>(() => !prefersReducedMotion());
  const [speed, setSpeed] = useState<number>(3);
  const [selectedCallsign, setSelectedCallsign] = useState<string | null>(null);

  const [leftOpen, setLeftOpen] = useState<boolean>(true);
  const [rightOpen, setRightOpen] = useState<boolean>(true);
  const [showVerticalRadar, setShowVerticalRadar] = useState<boolean>(false);
  const [demoStep, setDemoStep] = useState<number | null>(null);
  // Spotlight: hide traffic and labels, frame the static footprint, so the closures read
  const [spotlight, setSpotlight] = useState<boolean>(false);
  // The tour's last reentry step opens the independent-check table
  const [tourShowsCheck, setTourShowsCheck] = useState<boolean>(false);

  // Worldwide live ADS-B planes & click-anywhere breakup pin
  const [globalPlanes, setGlobalPlanes] = useState<GlobalPlaneTuple[]>([]);
  const [globalStats, setGlobalStats] = useState<{
    total: number;
    shown: number;
    source: string;
  }>({ total: 0, shown: 0, source: "loading" });
  const [showGlobalPlanes, setShowGlobalPlanes] = useState<boolean>(true);
  const [dropPinMode, setDropPinMode] = useState<boolean>(false);
  const [zoomWorldTrigger, setZoomWorldTrigger] = useState<number>(0);

  // 3D Camera & Realistic Terrain controls
  const [verticalScale, setVerticalScale] = useState<number>(5.5);
  const [cameraPitch, setCameraPitch] = useState<number>(48);
  const [cameraBearing, setCameraBearing] = useState<number>(10);
  const [cameraCommand, setCameraCommand] = useState<CameraCommand | null>(null);
  const [orbitDragMode, setOrbitDragMode] = useState<boolean>(false);
  const [autoOrbit, setAutoOrbit] = useState<boolean>(false);
  const [mapTheme, setMapTheme] = useState<MapTheme>("satellite");
  const [terrainExaggeration, setTerrainExaggeration] = useState<number>(6.5);
  const [showSpaceLayer, setShowSpaceLayer] = useState<boolean>(true);
  const [isGlobeMode, setIsGlobeMode] = useState<boolean>(false);
  // Read by the tour (a stable callback) to leave the globe once, not toggle it back
  const isGlobeModeRef = useRef(false);
  // When the tour last asked to leave the globe: a flight that is cut short (a drag mid-zoom)
  // leaves the map on the globe, so the request lapses and the next step asks again
  const globeExitAtRef = useRef(-Infinity);
  useEffect(() => {
    isGlobeModeRef.current = isGlobeMode;
    if (!isGlobeMode) globeExitAtRef.current = -Infinity;
  }, [isGlobeMode]);
  // The space-time view: height is time (utils/spaceTime.ts)
  const [spaceTime, setSpaceTime] = useState<boolean>(false);
  // Height is time, so one band at a time (or all of them, overlapping)
  const [spaceTimeBand, setSpaceTimeBand] = useState<string>("all");
  // Flight 7: the card setting what the FAA closed against the replay's plan (utils/flight7Record.ts)
  const [recordOpen, setRecordOpen] = useState<boolean>(true);
  const [recordFramed, setRecordFramed] = useState<boolean>(false);

  // Live CelesTrak Space Catalog & Conjunction Alert
  const [spaceCatalog, setSpaceCatalog] = useState<SpaceObject[]>(SPACE_CATALOG);
  const [spaceStats, setSpaceStats] = useState<{ count: number; source: string }>({
    count: SPACE_CATALOG.length,
    source: "cached-gp-catalog",
  });

  // Human-in-the-Loop ANSP Authority Release Gate
  const [authorityGateMode, setAuthorityGateMode] = useState<boolean>(false);
  const [approvedBands, setApprovedBands] = useState<Record<string, boolean>>({});

  // Follow-Flight Chase Cam, Conformal AI Validation Proof & Hotkey Guide
  const [followFlight, setFollowFlight] = useState<boolean>(false);
  const [validationOpen, setValidationOpen] = useState<boolean>(false);
  const [validationData, setValidationData] = useState<SurrogateValidationResponse | null>(null);
  const [validationLoading, setValidationLoading] = useState<boolean>(false);
  const [hotkeysOpen, setHotkeysOpen] = useState<boolean>(false);

  // Left panel tab, kept here so the map knows when the Space tab is open
  const [controlTab, setControlTab] = useState<ControlTab>("setup");
  const [spaceView, setSpaceView] = useState<SpaceView>("reentries");

  // Live Band Reopened HUD toast
  const [reopenToast, setReopenToast] = useState<string | null>(null);
  const prevTimeRef = useRef<number>(8.0);

  const [notamOpen, setNotamOpen] = useState<boolean>(false);
  const [notamData, setNotamData] = useState<NotamResponse | null>(null);
  const [notamLoading, setNotamLoading] = useState<boolean>(false);

  const abortRef = useRef<AbortController | null>(null);
  // Independent safety check of the plan on screen (a slower, separate request)
  const [safety, setSafety] = useState<SafetyState>({ check: null, loading: false, error: null });
  const simRequestRef = useRef<SimulationRequest | null>(null);

  const focusMode = !leftOpen && !rightOpen;

  const handleToggleFocus = useCallback(() => {
    if (leftOpen || rightOpen) {
      setLeftOpen(false);
      setRightOpen(false);
    } else {
      setLeftOpen(true);
      setRightOpen(true);
    }
  }, [leftOpen, rightOpen]);

  const handleSetCamera = useCallback(
    (pitch?: number, bearing?: number, duration = 650) => {
      if (pitch !== undefined) setCameraPitch(Math.round(pitch));
      if (bearing !== undefined) setCameraBearing(Math.round(bearing));
      setCameraCommand((prev) => ({
        pitch,
        bearing,
        duration,
        seq: (prev?.seq ?? 0) + 1,
      }));
    },
    []
  );

  const handleCameraChange = useCallback((pitch: number, bearing: number) => {
    setCameraPitch(pitch);
    setCameraBearing(bearing);
  }, []);

  const horizonBearing = sim ? (sim.scenario.heading_deg - 90 + 360) % 360 : 18;
  const defaultBearing = sim ? sim.scenario.map_view.bearing : 10;

  const handleToggleHorizon = useCallback(() => {
    if (cameraPitch >= 68) {
      handleSetCamera(48, defaultBearing, 750);
    } else {
      handleSetCamera(78, horizonBearing, 800);
      if (verticalScale < 6.5) setVerticalScale(7.0);
    }
  }, [cameraPitch, defaultBearing, horizonBearing, verticalScale, handleSetCamera]);

  // Into the space-time view: an oblique look at the hour standing over the closures; out of
  // it: back to the scenario's own view
  const frameSpaceTime = (s: SimulationResponse, band: string, duration: number) => {
    const cam = spaceTimeCamera(s, spaceTimeData(s, viewMode === "static", band), {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    setCameraPitch(cam.pitch);
    setCameraBearing(cam.bearing);
    setCameraCommand((prev) => ({ ...cam, duration, seq: (prev?.seq ?? 0) + 1 }));
  };
  const handleToggleSpaceTime = useCallback(() => {
    if (!sim || (isGlobeMode && !spaceTime)) return;
    const mv = sim.scenario.map_view;
    if (spaceTime) {
      setSpaceTime(false);
      setCameraPitch(mv.pitch);
      setCameraBearing(mv.bearing);
      setCameraCommand((prev) => ({
        center: [mv.longitude, mv.latitude],
        zoom: mv.zoom,
        pitch: mv.pitch,
        bearing: mv.bearing,
        duration: 900,
        seq: (prev?.seq ?? 0) + 1,
      }));
      return;
    }
    setSpaceTime(true);
    setFollowFlight(false);
    const band = busiestBand(sim);
    setSpaceTimeBand(band);
    frameSpaceTime(sim, band, 1100);
  }, [sim, spaceTime, viewMode, isGlobeMode]);
  // Out to the globe (G, or zooming out): the view is left behind
  useEffect(() => {
    if (isGlobeMode) setSpaceTime(false);
  }, [isGlobeMode]);
  // Flight 7: out to take in the whole FAA zone, and back to the breakup
  const handleFrameRecord = useCallback(() => {
    if (!sim) return;
    const mv = sim.scenario.map_view;
    const cam = recordFramed
      ? { center: [mv.longitude, mv.latitude] as [number, number], zoom: mv.zoom, pitch: mv.pitch, bearing: mv.bearing }
      : recordCamera({ width: window.innerWidth, height: window.innerHeight });
    setFollowFlight(false);
    setCameraPitch(cam.pitch);
    setCameraBearing(cam.bearing);
    setCameraCommand((prev) => ({ ...cam, duration: 1200, seq: (prev?.seq ?? 0) + 1 }));
    setRecordFramed(!recordFramed);
  }, [sim, recordFramed]);
  const scenarioId = sim?.scenario.scenario_id;
  useEffect(() => setRecordFramed(false), [scenarioId]);
  // A new scenario in the view: frame it once its own camera move has started
  const spaceTimeScenario = spaceTime && sim ? sim.scenario.scenario_id : null;
  useEffect(() => {
    if (!spaceTimeScenario || !sim) return;
    const timer = window.setTimeout(() => frameSpaceTime(sim, spaceTimeBand, 1200), 150);
    return () => window.clearTimeout(timer);
    // Only on a scenario change: the band and the plan's details do not move the camera
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceTimeScenario]);

  const loadGlobalPlanes = useCallback(async (force = false) => {
    try {
      const res = await fetchGlobalPlanes(3500, force);
      setGlobalPlanes(res.planes);
      setGlobalStats({
        total: res.total_airborne,
        shown: res.returned_count,
        source: res.source,
      });
    } catch {
      // Keep existing planes if transient refresh fails
    }
  }, []);

  // Load worldwide OpenSky traffic on mount & refresh every 60s
  useEffect(() => {
    if (!showGlobalPlanes) return;
    loadGlobalPlanes(false);
    const interval = window.setInterval(() => loadGlobalPlanes(false), 60000);
    return () => window.clearInterval(interval);
  }, [showGlobalPlanes, loadGlobalPlanes]);

  const loadSpaceCatalog = useCallback(async (force = false) => {
    try {
      const res = await fetchLiveSpaceCatalog(force);
      if (res.objects && res.objects.length > 0) {
        setSpaceCatalog(mapApiSpaceObjects(res.objects));
        setSpaceStats({ count: res.count, source: res.source });
      }
    } catch {
      // Keep cached catalog on transient failure
    }
  }, []);

  useEffect(() => {
    loadSpaceCatalog(false);
  }, [loadSpaceCatalog]);

  // Reentry watchlist: tracked objects in decaying orbits. The backend refreshes its element
  // feed every six hours; the list is re-read every half hour so the countdowns stay current.
  const [watchlist, setWatchlist] = useState<WatchlistResponse | null>(null);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const res = await fetchReentryWatchlist();
        if (live) {
          setWatchlist(res);
          setWatchlistError(null);
        }
      } catch (err) {
        if (live) setWatchlistError((err as Error).message);
      }
    };
    load();
    const interval = window.setInterval(load, 30 * 60 * 1000);
    return () => {
      live = false;
      window.clearInterval(interval);
    };
  }, []);

  // Ground track the planned object flies during its reentry window
  const [watchTrack, setWatchTrack] = useState<WatchTrack | null>(null);
  const trackedNorad = request.scenario_id === "tracked_reentry" ? request.tracked_norad_id : undefined;
  useEffect(() => {
    setWatchTrack(null);
    if (trackedNorad === undefined) return;
    const ctrl = new AbortController();
    fetchWatchTrack(trackedNorad, ctrl.signal)
      .then(setWatchTrack)
      .catch(() => {
        // The plan still shows; only the window's passes are missing
      });
    return () => ctrl.abort();
  }, [trackedNorad]);

  useEffect(() => {
    if (!selectedCallsign) setFollowFlight(false);
  }, [selectedCallsign]);

  // Breakup in orbit: the fragment cloud, played on a log time scale from the breakup to a year
  const [breakup, setBreakup] = useState<OrbitalBreakup | null>(null);
  const [breakupLoading, setBreakupLoading] = useState<boolean>(false);
  const [breakupError, setBreakupError] = useState<string | null>(null);
  const [breakupP, setBreakupP] = useState<number>(0);
  const [breakupPlaying, setBreakupPlaying] = useState<boolean>(false);
  const breakupCtrlRef = useRef<AbortController | null>(null);
  const breakupShownRef = useRef<boolean>(false);

  const handleRunBreakup = useCallback(async (event: BreakupEventKey, altKm: number) => {
    breakupCtrlRef.current?.abort();
    const ctrl = new AbortController();
    breakupCtrlRef.current = ctrl;
    setBreakupLoading(true);
    setBreakupError(null);
    try {
      const res = await fetchOrbitalBreakup(event, altKm, ctrl.signal);
      if (ctrl.signal.aborted) return;
      const first = !breakupShownRef.current;
      breakupShownRef.current = true;
      setBreakup(res);
      setBreakupP(0);
      setBreakupPlaying(true);
      if (first) {
        // Out to the globe, over the breakup
        setSpotlight(false);
        setCameraPitch(0);
        setCameraBearing(0);
        setCameraCommand((prev) => ({
          center: [res.breakup_lon, res.breakup_lat],
          zoom: 1.6,
          pitch: 0,
          bearing: 0,
          duration: 1800,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") setBreakupError((err as Error).message);
    } finally {
      if (breakupCtrlRef.current === ctrl) setBreakupLoading(false);
    }
  }, []);

  const handleClearBreakup = useCallback(() => {
    breakupCtrlRef.current?.abort();
    breakupShownRef.current = false;
    setBreakup(null);
    setBreakupPlaying(false);
    setBreakupP(0);
    setBreakupLoading(false);
  }, []);

  const handleToggleBreakupPlay = useCallback(() => {
    if (!breakupPlaying && breakupP >= 1) setBreakupP(0);
    setBreakupPlaying(!breakupPlaying);
  }, [breakupPlaying, breakupP]);

  const handleScrubBreakup = useCallback((p: number) => {
    setBreakupPlaying(false);
    setBreakupP(Math.max(0, Math.min(1, p)));
  }, []);

  // A year in 25 seconds
  useEffect(() => {
    if (!breakupPlaying) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      setBreakupP((p) => Math.min(1, p + dt / 25));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [breakupPlaying]);
  useEffect(() => {
    if (breakupPlaying && breakupP >= 1) setBreakupPlaying(false);
  }, [breakupPlaying, breakupP]);

  // Close approaches between tracked objects in the next day (and the breakup's fragments)
  const [conjunctions, setConjunctions] = useState<ConjunctionsResponse | null>(null);
  const [conjunctionsLoading, setConjunctionsLoading] = useState<boolean>(false);
  const [conjunctionsError, setConjunctionsError] = useState<string | null>(null);
  const [conjunctionsWithBreakup, setConjunctionsWithBreakup] = useState<boolean>(true);
  const [selectedConjunction, setSelectedConjunction] = useState<string | null>(null);
  const conjunctionsCtrlRef = useRef<AbortController | null>(null);
  const conjunctionsRef = useRef<ConjunctionsResponse | null>(null);
  conjunctionsRef.current = conjunctions;

  const runConjunctions = useCallback(async (withBreakup: boolean, brk: OrbitalBreakup | null) => {
    conjunctionsCtrlRef.current?.abort();
    const ctrl = new AbortController();
    conjunctionsCtrlRef.current = ctrl;
    setConjunctionsLoading(true);
    setConjunctionsError(null);
    try {
      const res = await fetchConjunctions(
        withBreakup && brk ? { event: brk.event, altKm: brk.alt_km } : null,
        ctrl.signal
      );
      if (ctrl.signal.aborted) return;
      const first = conjunctionsRef.current === null;
      setConjunctions(res);
      setSelectedConjunction((id) => (id && res.conjunctions.some((c) => c.id === id) ? id : null));
      if (first && res.conjunctions.length > 0) {
        // Out to the globe, over the most likely one
        const top = res.conjunctions[0];
        setSpotlight(false);
        setCameraPitch(0);
        setCameraBearing(0);
        setCameraCommand((prev) => ({
          center: [top.lon, top.lat],
          zoom: 1.6,
          pitch: 0,
          bearing: 0,
          duration: 1800,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") setConjunctionsError((err as Error).message);
    } finally {
      if (conjunctionsCtrlRef.current === ctrl) setConjunctionsLoading(false);
    }
  }, []);

  const handleScreenConjunctions = useCallback(() => {
    runConjunctions(conjunctionsWithBreakup, breakup);
  }, [runConjunctions, conjunctionsWithBreakup, breakup]);

  const handleClearConjunctions = useCallback(() => {
    conjunctionsCtrlRef.current?.abort();
    setConjunctions(null);
    setSelectedConjunction(null);
    setConjunctionsLoading(false);
  }, []);

  // Re-screen when the breakup the screening should include changes (run, re-run, cleared)
  const breakupKey = breakup ? `${breakup.event}|${breakup.alt_km}|${breakup.epoch_utc}` : null;
  useEffect(() => {
    const have = conjunctionsRef.current;
    if (!have) return;
    const want = conjunctionsWithBreakup && breakup ? `${breakup.event}|${breakup.alt_km}` : null;
    const got = have.breakup ? `${have.breakup.event}|${have.breakup.alt_km}` : null;
    if (want !== got) runConjunctions(conjunctionsWithBreakup, breakup);
  }, [breakupKey, conjunctionsWithBreakup]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSelectConjunction = useCallback((id: string | null) => {
    setSelectedConjunction(id);
    const c = id ? conjunctionsRef.current?.conjunctions.find((x) => x.id === id) : null;
    if (c) {
      setSpotlight(false);
      setCameraPitch(0);
      setCameraCommand((prev) => ({
        center: [c.lon, c.lat],
        zoom: 2.3,
        pitch: 0,
        duration: 1400,
        seq: (prev?.seq ?? 0) + 1,
      }));
    }
  }, []);

  const breakupModel = useMemo(() => (breakup ? prepareCloud(breakup) : null), [breakup]);
  const breakupHours = sliderToHours(breakupP);
  const breakupCloud = useMemo(() => {
    if (!breakup || !breakupModel) return null;
    return {
      points: cloudPositions(breakupModel, breakupHours),
      ring: parentRing(breakupModel, breakupHours),
      breakupLonLat: [breakup.breakup_lon, breakup.breakup_lat] as [number, number],
      altKm: breakup.alt_km,
    };
  }, [breakup, breakupModel, breakupHours]);

  // The control the mouse last pressed, which keeps focus after the click
  const mouseFocusedRef = useRef<Element | null>(null);
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      mouseFocusedRef.current = e.target instanceof Element ? e.target.closest("button, [role], input") : null;
    };
    // Focus that then moves anywhere else (Tab away and back) is the keyboard's again
    const onFocusIn = (e: FocusEvent) => {
      if (e.target !== mouseFocusedRef.current) mouseFocusedRef.current = null;
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("focusin", onFocusIn, true);
    };
  }, []);

  // Global keyboard shortcuts (Space, 1/2/3, H, F, G, S, A, C, Escape)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Leave browser/OS shortcuts (Cmd+C, Ctrl+F, Cmd+1 …) alone
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Only real text entry swallows hotkeys; a focused slider or checkbox must not
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target) {
        const tag = target.tagName;
        const nonTextInputTypes = ["range", "checkbox", "radio", "button", "submit", "reset", "color"];
        const isTextEntry =
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable ||
          (tag === "INPUT" && !nonTextInputTypes.includes((target as HTMLInputElement).type));
        if (isTextEntry) return;
        // Space on a button the keyboard moved to presses it, and must not also play or pause.
        // A button clicked with the mouse keeps focus too: there Space still plays or pauses.
        // (:focus-visible can't tell them apart: a key press makes a clicked button match it.)
        const isButton =
          target !== mouseFocusedRef.current &&
          (
          tag === "BUTTON" ||
          target.getAttribute("role") === "button" ||
          target.getAttribute("role") === "switch" ||
          (tag === "INPUT" && ["button", "submit", "reset", "checkbox", "radio"].includes((target as HTMLInputElement).type)));
        if (isButton && (e.code === "Space" || e.key === "Enter")) return;
      }
      // An open dialog takes the keyboard: only Escape gets through, and ? to close the list of shortcuts
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (dialog && e.key !== "Escape" && !(e.key === "?" && dialog.getAttribute("aria-label") === "Keyboard shortcuts")) return;

      if (e.key === "Escape") {
        setDropPinMode(false);
        setFollowFlight(false);
        setHotkeysOpen(false);
        setNotamOpen(false);
        setValidationOpen(false);
        return;
      }
      if (e.key === "?") {
        setHotkeysOpen((o) => !o);
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        setIsPlaying((p) => !p);
      } else if (e.key === "1") {
        setViewMode("daos");
      } else if (e.key === "2") {
        setViewMode("static");
      } else if (e.key === "3") {
        setViewMode("compare");
      } else if (e.key.toLowerCase() === "h") {
        handleToggleHorizon();
      } else if (e.key.toLowerCase() === "t") {
        handleToggleSpaceTime();
      } else if (e.key.toLowerCase() === "f") {
        handleToggleFocus();
      } else if (e.key.toLowerCase() === "d") {
        setSpotlight((v) => !v);
      } else if (e.key.toLowerCase() === "g") {
        setShowGlobalPlanes(true);
        setZoomWorldTrigger((n) => n + 1);
      } else if (e.key.toLowerCase() === "s") {
        setShowSpaceLayer((s) => !s);
      } else if (e.key.toLowerCase() === "a") {
        setAuthorityGateMode((m) => !m);
      } else if (e.key.toLowerCase() === "c" && selectedCallsign) {
        setFollowFlight((f) => !f);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleToggleHorizon, handleToggleFocus, handleToggleSpaceTime, selectedCallsign]);

  // Debounced simulation fetch whenever parameters change
  useEffect(() => {
    const timer = window.setTimeout(async () => {
      if (abortRef.current) {
        abortRef.current.abort();
      }
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setLoading(true);
      setError(null);
      try {
        const res = await runSimulation(request, ctrl.signal);
        simRequestRef.current = request;
        setSim(res);
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setError((err as Error).message);
        }
      } finally {
        // An aborted request must not clear the spinner of the newer one in flight
        if (abortRef.current === ctrl) {
          setLoading(false);
        }
      }
    }, 90);

    return () => window.clearTimeout(timer);
  }, [request]);

  // Once the plan has settled, check it against an independent run. It takes about a
  // second of server time, so wait for slider drags to stop and drop stale results.
  useEffect(() => {
    const req = simRequestRef.current;
    if (!sim || !req) return;
    setSafety({ check: null, loading: true, error: null });
    const ctrl = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const check = await runSafetyCheck(req, ctrl.signal);
        setSafety({ check, loading: false, error: null });
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setSafety({ check: null, loading: false, error: (err as Error).message });
        }
      }
    }, 600);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [sim]);

  // Replay the breakup as a shot: frame the explosion at its height, hold until the camera
  // is there, play through the fireball, then pull back to the closures as the fragments fall
  const blastShotRef = useRef<{ tBreak: number; view: MapViewConfig } | null>(null);
  const blastHoldRef = useRef<number | null>(null);

  // A launch anomaly first climbs from its pad to the breakup (utils/ascentFx.ts): the clock
  // waits at T+0 while it plays, counting down, then starts. Playing or seeking skips it.
  const [ascentSec, setAscentSec] = useState<number | null>(null);
  const ascentRunRef = useRef<{ start: number; durationS: number; realS: number } | null>(null);
  const stopClimb = useCallback(() => {
    ascentRunRef.current = null;
    setAscentSec(null);
  }, []);
  const climbing = ascentSec !== null;
  useEffect(() => {
    if (!climbing) return;
    let rafId = 0;
    const tick = (now: number) => {
      const run = ascentRunRef.current;
      if (!run) return;
      const k = (now - run.start) / (run.realS * 1000);
      if (k >= 1) {
        ascentRunRef.current = null;
        setAscentSec(null);
        setIsPlaying(true);
        return;
      }
      setAscentSec(-run.durationS * (1 - Math.max(0, k)));
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [climbing]);
  useEffect(() => {
    if (isPlaying && ascentRunRef.current) stopClimb();
  }, [isPlaying, stopClimb]);
  useEffect(() => stopClimb(), [sim, stopClimb]);

  // The tour's launch step replays the climb once the launch plan it asked for has arrived
  const tourClimbRef = useRef<SimulationRequest | null>(null);
  const handleReplayBreakup = useCallback(() => {
    setCurrentTimeMin(0);
    blastShotRef.current = null;
    if (blastHoldRef.current) window.clearTimeout(blastHoldRef.current);
    stopClimb();
    const fx = breakupFx(sim);
    const ascent = sim?.ascent && fx && fx.tMin === 0 ? sim.ascent : null;
    const startClimb = (delayMs: number): boolean => {
      if (!ascent) return false;
      setIsPlaying(false);
      ascentRunRef.current = {
        start: performance.now() + delayMs,
        durationS: ascent.duration_s,
        realS: ascentRealSec(ascent),
      };
      setAscentSec(-ascent.duration_s);
      return true;
    };
    if (!sim || !fx || isGlobeMode || spotlight || followFlight) {
      startClimb(0);
      return;
    }

    const mv = sim.scenario.map_view;
    const rad = Math.PI / 180;
    const pitch = 58;
    const bearing = mv.bearing;
    const heightM = fx.altM * verticalScale; // drawn height of the blast
    // On the ground, halfway between the breakup and the closure it causes, so both are in shot
    const ring = sim.static_closure_polygon;
    const cLon = ring.length > 0 ? ring.reduce((a, p) => a + p[0], 0) / ring.length : fx.lon;
    const cLat = ring.length > 0 ? ring.reduce((a, p) => a + p[1], 0) / ring.length : fx.lat;
    const groundLon = (fx.lon + cLon) / 2;
    const groundLat = (fx.lat + cLat) / 2;
    // A point h up appears where the ground h*tan(pitch) further on would: aim halfway up
    const along = 0.5 * heightM * Math.tan(pitch * rad);
    const center: [number, number] = [
      groundLon + (along * Math.sin(bearing * rad)) / (111200 * Math.cos(groundLat * rad)),
      groundLat + (along * Math.cos(bearing * rad)) / 111200,
    ];
    // Zoom so the column from the sea to the blast fills about 40% of the screen height
    // (0.27 here: perspective makes the top of the column look larger)
    const mPerPx0 = 78271.5 * Math.cos(fx.lat * rad);
    const zoom = Math.max(
      4.4,
      Math.min(7, Math.log2((mPerPx0 * 0.27 * (window.innerHeight || 800)) / (heightM * Math.sin(pitch * rad))))
    );
    const duration = 1400;
    setIsPlaying(false);
    setCameraPitch(pitch);
    setCameraBearing(bearing);
    setCameraCommand((prev) => ({ center, zoom, pitch, bearing, duration, seq: (prev?.seq ?? 0) + 1 }));
    blastShotRef.current = { tBreak: fx.tMin, view: mv };
    // The climb starts once the camera is there; without one, the clock does
    if (!startClimb(duration + 150)) {
      blastHoldRef.current = window.setTimeout(() => setIsPlaying(true), duration + 150);
    }
  }, [sim, isGlobeMode, spotlight, followFlight, verticalScale, stopClimb]);

  useEffect(() => {
    if (!sim || !tourClimbRef.current || simRequestRef.current !== tourClimbRef.current) return;
    tourClimbRef.current = null;
    handleReplayBreakup();
  }, [sim, handleReplayBreakup]);

  useEffect(() => {
    const shot = blastShotRef.current;
    if (!shot || currentTimeMin - shot.tBreak < 2.6) return;
    blastShotRef.current = null;
    const mv = shot.view;
    setCameraPitch(mv.pitch);
    setCameraBearing(mv.bearing);
    setCameraCommand((prev) => ({
      center: [mv.longitude, mv.latitude],
      zoom: mv.zoom,
      pitch: mv.pitch,
      bearing: mv.bearing,
      duration: 2600,
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, [currentTimeMin]);

  // A new plan, or the user taking the camera, ends the shot
  useEffect(() => {
    blastShotRef.current = null;
  }, [sim]);
  useEffect(
    () => () => {
      if (blastHoldRef.current) window.clearTimeout(blastHoldRef.current);
    },
    []
  );

  // A near-miss picked in the results panel: the camera goes there and playback slows
  // through it. Cleared by a new plan.
  const [nearMissFocus, setNearMissFocus] = useState<{ callsign: string; nonce: number } | null>(null);
  useEffect(() => setNearMissFocus(null), [sim]);
  const nearMisses = safety.check?.near_misses ?? null;
  const focusedNearMissMin = useMemo(
    () =>
      nearMissFocus ? nearMisses?.find((n) => n.callsign === nearMissFocus.callsign)?.time_min ?? null : null,
    [nearMissFocus, nearMisses]
  );
  const handleShowNearMiss = useCallback(
    (callsign: string) => {
      const nm = nearMisses?.find((n) => n.callsign === callsign);
      if (!nm) return;
      blastShotRef.current = null;
      if (blastHoldRef.current) window.clearTimeout(blastHoldRef.current);
      stopClimb();
      setFollowFlight(false);
      setIsPlaying(false);
      // Start a little before, while the flight is still approaching
      setCurrentTimeMin(Math.max(0, nm.time_min - 3));
      setNearMissFocus({ callsign, nonce: Date.now() });
      blastHoldRef.current = window.setTimeout(() => setIsPlaying(true), isGlobeMode ? 300 : 1800);
    },
    [nearMisses, isGlobeMode, stopClimb]
  );

  // Smooth 60fps animation loop for 4D playback; it slows around the breakup so the
  // explosion can be seen at any speed, and through a near-miss being shown
  const breakupMin = useMemo(() => breakupFx(sim)?.tMin ?? null, [sim]);
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dtSec = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      setCurrentTimeMin((prev) => {
        const rate =
          (breakupMin == null ? 1 : fxPlaybackRate(prev - breakupMin)) *
          (focusedNearMissMin == null ? 1 : nearMissPlaybackRate(prev - focusedNearMissMin));
        const next = prev + dtSec * speed * 0.9 * rate;
        return next > 60 ? 0 : next;
      });
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, speed, breakupMin, focusedNearMissMin]);

  // Trigger live HUD toast when playback crosses a band's reopen_min
  useEffect(() => {
    const prevT = prevTimeRef.current;
    prevTimeRef.current = currentTimeMin;
    if (!sim || !isPlaying || currentTimeMin <= prevT) return;

    const crossed = sim.band_reopen_schedule.find(
      (b) =>
        b.first_active_min !== null &&
        b.reopen_min > 0 &&
        b.reopen_min < 60 &&
        prevT < b.reopen_min &&
        currentTimeMin >= b.reopen_min
    );
    const replanAt = sim.reentry_window?.replan_min ?? null;
    if (replanAt !== null && prevT < replanAt && currentTimeMin >= replanAt) {
      setReopenToast(
        `Breakup seen at T+${sim.reentry_window?.observed_breakup_min} min · closures re-issued from T+${replanAt}`
      );
    } else if (crossed) {
      setReopenToast(
        `${crossed.band_label} reopened at T+${crossed.reopen_min} min`
      );
    }
  }, [currentTimeMin, isPlaying, sim]);

  // Auto-dismiss the reopen toast. Kept in its own effect so per-frame clock
  // updates don't cancel the timer.
  useEffect(() => {
    if (!reopenToast) return;
    const tId = window.setTimeout(() => setReopenToast(null), 3200);
    return () => window.clearTimeout(tId);
  }, [reopenToast]);

  const handleUpdateRequest = useCallback((patch: Partial<SimulationRequest>) => {
    setRequest((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleScenarioChange = useCallback((scenarioId: ScenarioId) => {
    setSelectedCallsign(null);
    setFollowFlight(false);
    setDropPinMode(false);
    setApprovedBands({});
    setCurrentTimeMin(6.0);
    setRequest((prev) => ({
      ...prev,
      // A pin or a tracked object turned live wind and traffic on for itself: leaving it
      // goes back to the built-in data (the switches still turn them on)
      ...(prev.scenario_id === "custom_global" || prev.scenario_id === "tracked_reentry"
        ? { use_live_wind: DEFAULT_REQUEST.use_live_wind, use_live_flights: DEFAULT_REQUEST.use_live_flights }
        : {}),
      band_hold_extra_min: undefined,
      scenario_id: scenarioId,
      custom_breakup_lat: undefined,
      custom_breakup_lon: undefined,
      custom_heading_deg: undefined,
      tracked_norad_id: undefined,
      breakup_alt_km: DEFAULT_BREAKUP_ALT_KM[scenarioId] ?? 68.0,
    }));
  }, []);

  // Plan a watchlist object's final pass, at its nominal reentry time and place
  const handlePlanTracked = useCallback((noradId: number) => {
    setSelectedCallsign(null);
    setFollowFlight(false);
    setDropPinMode(false);
    setApprovedBands({});
    setCurrentTimeMin(6.0);
    setIsPlaying(true);
    setRequest((prev) => ({
      ...prev,
      band_hold_extra_min: undefined,
      scenario_id: "tracked_reentry",
      tracked_norad_id: noradId,
      custom_breakup_lat: undefined,
      custom_breakup_lon: undefined,
      custom_heading_deg: undefined,
      breakup_alt_km: DEFAULT_BREAKUP_ALT_KM.tracked_reentry,
      // No scripted traffic there: what is flying near it now (the Live traffic switch turns
      // it into a synthetic corridor), as for a dropped pin
      use_live_flights: true,
    }));
  }, []);

  const handleDropCustomBreakup = useCallback((lat: number, lon: number) => {
    setDropPinMode(false);
    setSelectedCallsign(null);
    setCurrentTimeMin(6.0);
    setIsPlaying(true);
    const clampedLat = Math.max(-68, Math.min(68, lat));
    setRequest((prev) => ({
      ...prev,
      scenario_id: "custom_global",
      band_hold_extra_min: undefined,
      custom_breakup_lat: Number(clampedLat.toFixed(4)),
      custom_breakup_lon: Number(lon.toFixed(4)),
      custom_heading_deg: prev.custom_heading_deg ?? 85,
      use_live_wind: true,
      use_live_flights: true,
    }));
  }, []);

  const applyDemoStep = useCallback((stepIdx: number | null) => {
    setDemoStep(stepIdx);
    setDropPinMode(false);
    // A climb still playing from the launch step would start the clock when it ends
    stopClimb();
    tourClimbRef.current = null;
    // The step's plan on default settings (stepping back from the worse-weather step resets
    // them); the request is only touched when it changes, so stepping doesn't re-run a plan
    const ensure = (patch: Partial<SimulationRequest>) =>
      setRequest((prev) => {
        const next = { ...DEFAULT_REQUEST, ...patch };
        const keys = new Set([...Object.keys(prev), ...Object.keys(next)]) as Set<keyof SimulationRequest>;
        return [...keys].every((k) => prev[k] === next[k]) ? prev : next;
      });
    const at = (t: number, playing: boolean) => {
      setCurrentTimeMin(t);
      setIsPlaying(playing);
    };
    if (stepIdx === null) {
      setShowVerticalRadar(false);
      setSpotlight(false);
      setTourShowsCheck(false);
      setViewMode("daos");
      setRequest((prev) => {
        // Pins and tracked objects need more than a scenario id: go back to the Caribbean
        const scenario_id =
          prev.scenario_id === "custom_global" || prev.scenario_id === "tracked_reentry"
            ? "caribbean_breakup"
            : prev.scenario_id;
        return {
          ...DEFAULT_REQUEST,
          scenario_id,
          breakup_alt_km: DEFAULT_BREAKUP_ALT_KM[scenario_id] ?? 68.0,
        };
      });
      setIsPlaying(true);
      return;
    }
    // The tour tells the airspace story: leave the globe and the Space tab (which hide the
    // airspace there) and stop the orbital cloud's clock, whatever the user had open before
    if (isGlobeModeRef.current && performance.now() - globeExitAtRef.current > 2000) {
      globeExitAtRef.current = performance.now();
      setZoomWorldTrigger((n) => n + 1);
    }
    setControlTab((t) => (t === "space" ? "setup" : t));
    setBreakupPlaying(false);
    setTourShowsCheck(stepIdx === 4);
    if (stepIdx <= 4) {
      if (stepIdx === 0) setRequest({ ...DEFAULT_REQUEST, ...TOUR_REENTRY });
      else ensure(TOUR_REENTRY);
    }
    if (stepIdx === 0) {
      setViewMode("static");
      setSpotlight(true);
      setShowVerticalRadar(false);
      at(10, false);
    } else if (stepIdx === 1) {
      setViewMode("daos");
      setSpotlight(true);
      setShowVerticalRadar(false);
      at(2, false);
    } else if (stepIdx === 2) {
      setViewMode("daos");
      setSpotlight(true);
      setShowVerticalRadar(false);
      at(6, false);
    } else if (stepIdx === 3) {
      setViewMode("daos");
      setSpotlight(false);
      setShowVerticalRadar(true);
      at(14, true);
    } else if (stepIdx === 4) {
      setViewMode("daos");
      setSpotlight(false);
      setShowVerticalRadar(false);
      at(24, true);
    } else if (stepIdx === TOUR_CLIMB_STEP) {
      setViewMode("daos");
      setSpotlight(false);
      setShowVerticalRadar(false);
      // Always a new request, so the plan is fetched again and the climb replays when it lands
      const launch = { ...DEFAULT_REQUEST, ...TOUR_LAUNCH };
      tourClimbRef.current = launch;
      setRequest(launch);
      at(0, false);
    } else if (stepIdx === 6) {
      ensure(TOUR_LAUNCH);
      setViewMode("daos");
      setSpotlight(false);
      setShowVerticalRadar(true);
      at(5, true);
    } else if (stepIdx === 7) {
      ensure(TOUR_LAUNCH);
      setViewMode("daos");
      setSpotlight(false);
      setShowVerticalRadar(false);
      at(26, true);
    } else if (stepIdx === 8) {
      setViewMode("compare");
      setSpotlight(false);
      setShowVerticalRadar(true);
      setRequest({
        ...DEFAULT_REQUEST,
        scenario_id: "caribbean_breakup",
        engine: "surrogate",
        wind_speed_multiplier: 1.8,
        uncertainty_scale: 1.9,
        risk_threshold_pc: 1e-8,
      });
      at(14, true);
    }
  }, [stopClimb]);

  const handleOpenNotam = useCallback(async () => {
    setNotamOpen(true);
    setNotamLoading(true);
    try {
      const res = await fetchNotam(request);
      setNotamData(res);
    } catch (err) {
      setError((err as Error).message);
      setNotamOpen(false);
    } finally {
      setNotamLoading(false);
    }
  }, [request]);

  const handleOpenValidation = useCallback(async () => {
    setValidationOpen(true);
    setValidationLoading(true);
    try {
      const res = await fetchSurrogateValidation();
      setValidationData(res);
    } catch (err) {
      setError((err as Error).message);
      setValidationOpen(false);
    } finally {
      setValidationLoading(false);
    }
  }, []);

  const bandHoldExtraMin = request.band_hold_extra_min ?? NO_HOLDS;

  // A band whose debris has gone, waiting for the controller: still shown closed. A hold
  // ("Hold 10 min") is part of the plan itself (band_hold_extra_min, built by the backend),
  // so the headline, delays and CO2 follow it. How long an approval takes is not known, so
  // the headline is not guessed for it: the panel says it is waiting instead.
  const { heldBandIds, pendingBand } = useMemo(() => {
    if (!sim) {
      return { heldBandIds: [] as string[], pendingBand: null };
    }
    const held: string[] = [];
    let firstPending: { band_id: string; band_label: string; reopen_min: number } | null = null;
    for (const band of sim.band_reopen_schedule) {
      if (band.first_active_min === null) continue;
      const isPending =
        authorityGateMode && currentTimeMin >= band.reopen_min && !approvedBands[band.band_id];
      if (!isPending) continue;
      held.push(band.band_id);
      if (!firstPending) {
        firstPending = { band_id: band.band_id, band_label: band.band_label, reopen_min: band.reopen_min };
      }
    }
    return { heldBandIds: held, pendingBand: firstPending };
  }, [sim, authorityGateMode, approvedBands, currentTimeMin]);

  const handleApproveBand = useCallback((bandId: string) => {
    setApprovedBands((prev) => ({ ...prev, [bandId]: true }));
  }, []);

  const handleHoldBand = useCallback((bandId: string) => {
    // A new plan, with the band kept closed 10 min longer
    setRequest((prev) => {
      const holds = prev.band_hold_extra_min ?? {};
      return { ...prev, band_hold_extra_min: { ...holds, [bandId]: (holds[bandId] ?? 0) + 10 } };
    });
    setApprovedBands((prev) => {
      const next = { ...prev };
      delete next[bandId];
      return next;
    });
  }, []);

  // Sensor locks go to the backend, which fuses them into the uncertainty both engines run with
  const sensors = request.sensors ?? ALL_SENSORS_LOCKED;
  const handleToggleSensor = useCallback((key: keyof SensorLocks) => {
    setRequest((r) => {
      const locks = r.sensors ?? ALL_SENSORS_LOCKED;
      return { ...r, sensors: { ...locks, [key]: !locks[key] } };
    });
  }, []);

  // The globe's clock, for the sun: a tracked object's scenario starts at its reentry time;
  // the built-in scenarios start when the app was opened
  const [sessionStartMs] = useState(() => Math.floor(Date.now() / 60000) * 60000);
  const opensUtc = sim?.reentry_window?.opens_utc;
  const globeClockMs = (opensUtc ? Date.parse(opensUtc) : sessionStartMs) + currentTimeMin * 60000;

  // Space mode: in the Space tab on the globe, the map shows space only (no airspace scenario)
  const spaceMode = controlTab === "space" && isGlobeMode;
  const topConjunction = conjunctions?.conjunctions[0] ?? null;

  // Open Space > Conjunctions: on a close approach, or screening if none has run
  const handleOpenConjunctions = useCallback(
    (id: string | null) => {
      setLeftOpen(true);
      setControlTab("space");
      setSpaceView("conjunctions");
      if (id) handleSelectConjunction(id);
      else if (!conjunctionsRef.current) handleScreenConjunctions();
    },
    [handleSelectConjunction, handleScreenConjunctions]
  );

  return (
    <div className="app-shell">
      <MapViewport
        sim={sim}
        currentTimeMin={currentTimeMin}
        viewMode={viewMode}
        selectedCallsign={selectedCallsign}
        onSelectCallsign={setSelectedCallsign}
        windSpeedMultiplier={request.wind_speed_multiplier}
        windDirOffsetDeg={request.wind_dir_offset_deg}
        globalPlanes={globalPlanes}
        showGlobalPlanes={showGlobalPlanes && !spotlight}
        dropPinMode={dropPinMode}
        onDropCustomBreakup={handleDropCustomBreakup}
        zoomWorldTrigger={zoomWorldTrigger}
        verticalScale={verticalScale}
        cameraPitch={cameraPitch}
        cameraBearing={cameraBearing}
        cameraCommand={cameraCommand}
        orbitDragMode={orbitDragMode}
        autoOrbit={autoOrbit}
        onCameraChange={handleCameraChange}
        mapTheme={mapTheme}
        terrainExaggeration={terrainExaggeration}
        showSpaceLayer={showSpaceLayer && !spotlight}
        onGlobeModeChange={setIsGlobeMode}
        spaceCatalog={spaceCatalog}
        followFlight={followFlight}
        onStopFollowFlight={() => {
          setFollowFlight(false);
          blastShotRef.current = null;
        }}
        heldBandIds={heldBandIds}
        spaceMode={spaceMode}
        globeClockMs={globeClockMs}
        spotlight={spotlight}
        watchTrack={spotlight ? null : watchTrack}
        breakupCloud={spotlight ? null : breakupCloud}
        conjunctions={spotlight ? null : conjunctions?.conjunctions ?? null}
        selectedConjunction={selectedConjunction}
        nearMisses={spotlight ? null : nearMisses}
        nearMissFocus={nearMissFocus}
        ascentSec={ascentSec}
        sensors={sensors}
        spaceTime={spaceTime}
        spaceTimeBand={spaceTimeBand}
        onFocusNearMiss={handleShowNearMiss}
        onSelectConjunction={handleSelectConjunction}
        insetLeft={leftOpen ? 282 : 0}
        insetRight={rightOpen ? 310 : 0}
      />

      {/* Unified 48px Top Command Bar */}
      <TopCommandBar
        scenarioId={request.scenario_id}
        customLat={request.custom_breakup_lat}
        customLon={request.custom_breakup_lon}
        trackedName={
          request.scenario_id === "tracked_reentry"
            ? watchlist?.entries.find((e) => e.norad_id === request.tracked_norad_id)?.name ??
              breakup?.first_reentries.find((r) => r.id === request.tracked_norad_id)?.name ??
              (sim?.scenario.event_type === "reentry" ? sim.scenario.name.split(" · ")[0] : undefined) ??
              `NORAD ${request.tracked_norad_id}`
            : undefined
        }
        viewMode={viewMode}
        showGlobalPlanes={showGlobalPlanes}
        globalShownCount={globalStats.shown}
        dropPinMode={dropPinMode}
        showVerticalRadar={showVerticalRadar}
        isHorizon={cameraPitch >= 68}
        isGlobeMode={isGlobeMode}
        showSpaceLayer={showSpaceLayer}
        demoActive={demoStep !== null}
        focusMode={focusMode}
        spotlight={spotlight}
        onScenarioChange={handleScenarioChange}
        onViewModeChange={setViewMode}
        onToggleGlobalPlanes={() => setShowGlobalPlanes((g) => !g)}
        onZoomWorld={() => {
          setShowGlobalPlanes(true);
          setZoomWorldTrigger((n) => n + 1);
        }}
        onToggleSpaceLayer={() => setShowSpaceLayer((s) => !s)}
        onToggleDropPin={() => setDropPinMode((d) => !d)}
        onToggleVerticalRadar={() => setShowVerticalRadar((v) => !v)}
        onToggleHorizon={handleToggleHorizon}
        isSpaceTime={spaceTime}
        onToggleSpaceTime={handleToggleSpaceTime}
        onToggleDemo={() => applyDemoStep(demoStep === null ? 0 : null)}
        onToggleFocus={handleToggleFocus}
        onToggleSpotlight={() => setSpotlight((v) => !v)}
        onOpenHotkeys={() => setHotkeysOpen(true)}
      />

      {/* Zen Focus Mode Mini KPI Pill (when both sidebars are hidden) */}
      {focusMode && sim && (
        <div className="zen-kpi-pill glass-panel mono">
          <span style={{ color: "#22c55e", fontWeight: 600 }}>
            {sim.economics.volume_hours_saved_pct}% airspace freed
          </span>
          <span style={{ color: "#f4f4f5", fontWeight: 600 }}>
            ${sim.economics.total_economic_savings_usd.toLocaleString()}
          </span>
          <span style={{ color: "#a1a1aa" }}>
            {sim.economics.flights_kept_operational} of {sim.economics.static_blocked_flights} kept moving
          </span>
          <span style={{ color: "#d4d4d8" }}>
            Pc {sim.economics.max_aircraft_risk_pc.toExponential(1)}
          </span>
        </div>
      )}

      {/* Top-centre stack: the tour or pin prompt, then any toast below it */}
      <div className="top-center-stack">
        {/* Drop Breakup Pin Floating Prompt */}
        {dropPinMode && (
          <div
            className="demo-tour-banner glass-panel"
            style={{
              borderColor: "rgba(244, 63, 94, 0.55)",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 600, color: "#fda4af" }}>
              Click the map to place the breakup (Esc to cancel)
            </span>
            <button
              className="rail-collapse-btn"
              onClick={() => setDropPinMode(false)}
              title="Cancel"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {/* Space-time view: what the height means */}
        {spaceTime && !isGlobeMode && demoStep === null && !dropPinMode && sim && (
          <div className="demo-tour-banner glass-panel space-time-key">
            <span style={{ fontWeight: 600, color: "#f4f4f5", fontSize: 12 }}>Space-time view: height is time</span>
            <div style={{ display: "flex", gap: 4, flexWrap: "nowrap" }}>
                {[...sim.band_reopen_schedule]
                  .sort((a, b) => b.lower_fl - a.lower_fl)
                  .map((b) => (
                    <button
                      key={b.band_id}
                      style={{ whiteSpace: "nowrap" }}
                      className={`chip ${spaceTimeBand === b.band_id ? "on" : ""}`}
                      onClick={() => setSpaceTimeBand(b.band_id)}
                      title={`Show the ${b.band_label} band and the flights that cruise in it`}
                    >
                      {b.band_label}
                    </button>
                  ))}
                <button
                  className={`chip ${spaceTimeBand === "all" ? "on" : ""}`}
                  onClick={() => setSpaceTimeBand("all")}
                  title="Every band at once: they overlap, since height shows time, not altitude"
                >
                  All
                </button>
            </div>
            <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
              T+0 on the ground, T+60 at the top. The static closure stands all hour at every level;{" "}
              {spaceTimeBand === "all"
                ? `the 4D plan closes ${Math.round(100 * closedShare(sim, "all"))}% of its volume-hours (the bands overlap here).`
                : `in ${sim.band_reopen_schedule.find((b) => b.band_id === spaceTimeBand)?.band_label ?? "this band"} the 4D plan closes ${Math.round(
                    100 * closedShare(sim, spaceTimeBand)
                  )}% of its area-minutes.`}{" "}
              Flights are lines through time: a hold is a pillar at the gate, a red stretch is where a filed route met a
              closure.
            </span>
          </div>
        )}

        {/* Flight 7: what the FAA closed against what the replay's plan needed */}
        {sim?.scenario.scenario_id === "starship_flight7" &&
          !spaceTime &&
          !isGlobeMode &&
          demoStep === null &&
          !dropPinMode &&
          (() => {
            // Folded: the legend's "What the FAA closed" brings it back
            if (!recordOpen) return null;
            const rec = recordComparison(sim);
            const max = Math.max(rec.faaKm2h, rec.staticKm2h, rec.daosKm2h);
            const k = (v: number) => `${Math.round(v / 1000).toLocaleString("en-US")}k`;
            const rows: [string, number, string, string][] = [
              ["FAA, 16 Jan 2025", rec.faaKm2h, "#a78bfa", `${Math.round(rec.faaAreaKm2).toLocaleString("en-US")} km² for about ${FAA_CLOSED_MIN} min`],
              ["Replay: static", rec.staticKm2h, "#f87171", `${Math.round(sim.economics.static_area_km2).toLocaleString("en-US")} km² for the hour`],
              ["Replay: 4D plan", rec.daosKm2h, "#fb7185", "its volumes, band by band, as they shrink"],
            ];
            return (
              <div className="demo-tour-banner glass-panel" style={{ borderColor: "rgba(167,139,250,0.45)", gap: 7 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 600, color: "#f4f4f5", fontSize: 12 }}>
                    Flight 7: what was closed vs what was needed
                  </span>
                  <button
                    className="rail-collapse-btn"
                    onClick={() => setRecordOpen(false)}
                    title="Fold the card (What the FAA closed, in the legend, brings it back)"
                  >
                    <X size={12} />
                  </button>
                </div>
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  Airspace closed: area x hours, every level up to FL450 (km²·h)
                </span>
                {rows.map(([label, v, color, note]) => (
                  <div key={label} title={note} style={{ display: "grid", gridTemplateColumns: "104px 1fr 44px", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 11, color: "var(--text-secondary)", whiteSpace: "nowrap" }}>{label}</span>
                    <div style={{ height: 8, borderRadius: 4, background: "rgba(255,255,255,0.05)" }}>
                      <div style={{ width: `${Math.max(1.5, (100 * v) / max)}%`, height: "100%", borderRadius: 4, background: color }} />
                    </div>
                    <span className="mono" style={{ fontSize: 11, color: "#e4e4e7", textAlign: "right" }}>{k(v)}</span>
                  </div>
                ))}
                <span style={{ fontSize: 11, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                  The FAA closed {Math.round(rec.faaKm2h / rec.daosKm2h)} times what the 4D plan needs
                  {rec.touchdownsInside !== null &&
                    `, and ${Math.round(100 * rec.touchdownsInside)}% of the replay's ${rec.touchdowns} debris touchdowns fall inside its zone`}
                  . The replay knows where the breakup was (fitted to where debris was found); the FAA drew its zone from
                  the last known position and pre-launch calculations.
                </span>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <a
                    href={RECORD_SOURCE.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{ fontSize: 11.5, color: "var(--text-muted)" }}
                    title="The FAA's zones are ProPublica's map data for this article"
                  >
                    Map data: {RECORD_SOURCE.title}
                  </a>
                  <button className="speed-pill active" onClick={handleFrameRecord}>
                    {recordFramed ? "Back to the breakup" : "Show the whole FAA zone"}
                  </button>
                </div>
              </div>
            );
          })()}

        {/* Guided Demo Tour Caption Card */}
        {demoStep !== null && !dropPinMode && (
          <div className="demo-tour-banner glass-panel">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontWeight: 600, color: "#f4f4f5", fontSize: 12 }}>
                {demoStep + 1} of {TOUR.length} · {TOUR[demoStep].title}
              </span>
              <button
                className="rail-collapse-btn"
                onClick={() => applyDemoStep(null)}
                title="Exit tour"
              >
                <X size={12} />
              </button>
            </div>
            <div style={{ fontSize: 11.5, color: "#cbd5e1", lineHeight: 1.45 }}>
              {/* Until the step's own run lands, say nothing numeric rather than quote the last scenario */}
            {(() => {
              const fresh = !loading && sim !== null && simRequestRef.current === request;
              return TOUR[demoStep].body({
                sim: fresh ? sim : null,
                safety: fresh ? safety : { ...safety, check: null },
              });
            })()}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <button
                className="speed-pill"
                disabled={demoStep === 0}
                style={{ opacity: demoStep === 0 ? 0.4 : 1, display: "inline-flex", alignItems: "center", gap: 4 }}
                onClick={() => applyDemoStep(Math.max(0, demoStep - 1))}
              >
                <ChevronLeft size={12} /> Prev
              </button>
              <div style={{ display: "flex", gap: 6 }}>
                {TOUR.map((_, idx) => (
                  <span
                    key={idx}
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 99,
                      background: idx === demoStep ? "#f4f4f5" : "rgba(255,255,255,0.2)",
                    }}
                  />
                ))}
              </div>
              <button
                className="speed-pill active"
                style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                onClick={() =>
                  demoStep < TOUR.length - 1
                    ? applyDemoStep(demoStep + 1)
                    : applyDemoStep(null)
                }
              >
                {demoStep < TOUR.length - 1 ? "Next" : "Finish"} <ChevronRight size={12} />
              </button>
            </div>
          </div>
        )}

        {/* Live Band Reopened HUD Toast or ANSP Authority Release Gate */}
        {pendingBand && !dropPinMode ? (
          <div className="reopen-toast" style={{ pointerEvents: "auto", gap: 10 }}>
            <span className="status-dot" style={{ width: 6, height: 6, background: "#eab308" }} />
            <span className="mono">
              {pendingBand.band_label} is below the risk target</span>
            <span style={{ color: "var(--text-muted)" }}>Reopen?
            </span>
            <button
              className="speed-pill active"
              style={{ color: "#86efac", borderColor: "rgba(34,197,94,0.4)" }}
              onClick={() => handleApproveBand(pendingBand.band_id)}
            >
              Approve
            </button>
            <button
              className="speed-pill"
              onClick={() => handleHoldBand(pendingBand.band_id)}
            >
              Hold 10 min
            </button>
          </div>
        ) : (
          reopenToast &&
          !dropPinMode &&
          !spaceMode && (
            <div className="reopen-toast">
              <span className="status-dot" style={{ width: 6, height: 6, background: "#22c55e" }} />
              <span className="mono">{reopenToast}</span>
            </div>
          )
        )}
      </div>

      {/* Left Control Rail (Collapsible) */}
      {leftOpen ? (
        <ControlPanel
          tab={controlTab}
          onTabChange={setControlTab}
          spaceView={spaceView}
          onSpaceViewChange={setSpaceView}
          request={request}
          sim={sim}
          loading={loading}
          onUpdateRequest={handleUpdateRequest}
          currentTimeMin={currentTimeMin}
          onCollapse={() => setLeftOpen(false)}
          globalStats={globalStats}
          onRefreshGlobal={() => loadGlobalPlanes(true)}
          spaceStats={spaceStats}
          onRefreshSpace={() => loadSpaceCatalog(true)}
          onOpenValidation={handleOpenValidation}
          authorityGateMode={authorityGateMode}
          onToggleAuthorityGate={() => setAuthorityGateMode((m) => !m)}
          bandHoldExtraMin={bandHoldExtraMin}
          approvedBands={approvedBands}
          onApproveBand={handleApproveBand}
          onHoldBand={handleHoldBand}
          sensors={sensors}
          onToggleSensor={handleToggleSensor}
          dropPinMode={dropPinMode}
          onToggleDropPin={() => setDropPinMode((d) => !d)}
          watchlist={watchlist}
          watchlistError={watchlistError}
          onPlanTracked={handlePlanTracked}
          breakup={breakup}
          breakupModel={breakupModel}
          breakupLoading={breakupLoading}
          breakupError={breakupError}
          onRunBreakup={handleRunBreakup}
          onClearBreakup={handleClearBreakup}
          breakupP={breakupP}
          onScrubBreakup={handleScrubBreakup}
          breakupPlaying={breakupPlaying}
          onToggleBreakupPlay={handleToggleBreakupPlay}
          conjunctions={conjunctions}
          conjunctionsLoading={conjunctionsLoading}
          conjunctionsError={conjunctionsError}
          onScreenConjunctions={handleScreenConjunctions}
          onClearConjunctions={handleClearConjunctions}
          conjunctionsWithBreakup={conjunctionsWithBreakup}
          onToggleConjunctionsBreakup={() => setConjunctionsWithBreakup((v) => !v)}
          selectedConjunction={selectedConjunction}
          onSelectConjunction={handleSelectConjunction}
        />
      ) : (
        <button
          className="rail-reopen-btn left glass-panel"
          style={{ top: focusMode ? 90 : 54 }}
          onClick={() => setLeftOpen(true)}
        >
          <PanelLeftOpen size={13} color="#a1a1aa" />
          <span>Controls</span>
        </button>
      )}

      {/* Right Analytics Rail (Collapsible) */}
      {rightOpen && spaceMode ? (
        // The space view hides the airspace plan, so its results would describe nothing on screen
        <SpaceResultsPanel
          spaceStats={spaceStats}
          conjunctions={conjunctions}
          conjunctionsLoading={conjunctionsLoading}
          clockMs={globeClockMs}
          onOpenConjunctions={handleOpenConjunctions}
          onBackToAirspace={() => setControlTab("setup")}
          onCollapse={() => setRightOpen(false)}
        />
      ) : rightOpen ? (
        <AnalyticsPanel
          sim={sim}
          currentTimeMin={currentTimeMin}
          selectedCallsign={selectedCallsign}
          onSelectCallsign={setSelectedCallsign}
          followFlight={followFlight}
          onToggleFollowFlight={() => setFollowFlight((f) => !f)}
          onOpenValidation={handleOpenValidation}
          awaitingApproval={pendingBand?.band_label ?? null}
          safety={safety}
          forceShowCheck={tourShowsCheck}
          onOpenNotam={handleOpenNotam}
          onCollapse={() => setRightOpen(false)}
          onShowNearMiss={handleShowNearMiss}
        />
      ) : (
        <button
          className="rail-reopen-btn right glass-panel"
          onClick={() => setRightOpen(true)}
        >
          <PanelRightOpen size={13} color="#a1a1aa" />
          <span>Results</span>
        </button>
      )}

      {/* 2D Vertical Cross-Section Radar Drawer */}
      {showVerticalRadar && (
        <VerticalProfilePanel
          sim={sim}
          currentTimeMin={currentTimeMin}
          selectedCallsign={selectedCallsign}
          onClose={() => setShowVerticalRadar(false)}
        />
      )}

      {/* Slim 36px Camera Strip + Popover */}
      <CameraDock
        pitch={cameraPitch}
        bearing={cameraBearing}
        verticalScale={verticalScale}
        orbitDragMode={orbitDragMode}
        autoOrbit={autoOrbit}
        rightOffsetPx={rightOpen ? 324 : 10}
        horizonBearing={horizonBearing}
        defaultBearing={defaultBearing}
        mapTheme={mapTheme}
        terrainExaggeration={terrainExaggeration}
        onSetCamera={handleSetCamera}
        onChangeVerticalScale={setVerticalScale}
        onToggleOrbitDrag={setOrbitDragMode}
        onToggleAutoOrbit={() => setAutoOrbit((a) => !a)}
        onChangeMapTheme={setMapTheme}
        onChangeTerrainExaggeration={setTerrainExaggeration}
      />

      {/* Globe badge: the most likely close approach in orbit, from the conjunction screening */}
      {isGlobeMode && (spaceMode || !reopenToast) && !pendingBand && !dropPinMode && demoStep === null && (
        <div
          className="space-regime-badge glass-panel mono"
          style={{ pointerEvents: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}
        >
          <span>
            {topConjunction
              ? `Most likely close approach: ${topConjunction.primary.name} x ${topConjunction.secondary.name}, ${
                  topConjunction.miss_km < 1
                    ? `${Math.round(topConjunction.miss_km * 1000)} m`
                    : `${topConjunction.miss_km.toFixed(1)} km`
                } apart, ${fmtOdds(topConjunction.pc)}`
              : conjunctionsLoading
              ? "Screening tracked objects for close approaches…"
              : `${spaceStats.count} tracked objects · ${spaceStats.source}`}
          </span>
          {!conjunctionsLoading && (
            <button
              className="speed-pill"
              style={{
                fontSize: 11,
                color: topConjunction?.status === "act" ? "#fca5a5" : "#fde047",
                borderColor: topConjunction?.status === "act" ? "rgba(239,68,68,0.45)" : "rgba(234,179,8,0.45)",
              }}
              onClick={() => handleOpenConjunctions(topConjunction?.id ?? null)}
              title={
                topConjunction
                  ? "Show this close approach and plan an avoidance burn"
                  : "Screen every tracked object for close approaches in the next day"
              }
            >
              {topConjunction ? "Plan burn" : "Screen close approaches"}
            </button>
          )}
        </div>
      )}

      {/* Bottom Legend Strip */}
      {!showVerticalRadar && (
        <div
          className="map-legend glass-panel"
          style={{
            left: leftOpen ? 296 : 10,
            // Wrap before the camera strip and the right panel
            maxWidth: `calc(100% - ${(leftOpen ? 296 : 10) + (rightOpen ? 324 : 10) + 46}px)`,
          }}
        >
          {spotlight ? (
            <>
              <BandRampLegend label="4D closure now, FL450 to SFC" />
              <span className="legend-item">
                <span className="legend-swatch dashed" />
                Static closure, every level, all hour
              </span>
              <span className="legend-item">
                <span className="legend-dot" style={{ background: "#a0a0a8" }} />
                Flights
              </span>
            </>
          ) : spaceMode ? (
            <span className="legend-item" style={{ color: "var(--text-muted)" }} title="Leave the Space tab to show flights and closures again">
              Space view: airspace hidden
            </span>
          ) : (
            <>
            {!isGlobeMode && <BandRampLegend label="4D closure, FL450 to SFC" />}
            <span className="legend-item">
              <span className="legend-dot" style={{ background: "#10b981" }} />
              Clear
            </span>
            <span className="legend-item">
              <span className="legend-dot" style={{ background: "#fbbf24" }} />
              Rerouted or held
            </span>
            <span className="legend-item">
              <span className="legend-dot" style={{ background: "#ef4444" }} />
              Blocked by static closure
            </span>
            <span className="legend-item">
              <span className="legend-dot" style={{ background: "#7dd3fc" }} />
              Other live traffic
            </span>
            {!spotlight && !isGlobeMode && !spaceTime && (
              <span
                className="legend-item"
                title="Streaks flowing with the wind at the middle of each closure band and at 20 km, labelled with where it blows from and how hard. They turn and speed up with height: that shear is what drifts the debris sideways. Drawn 20 times faster than the wind blows."
              >
                <span className="legend-line" style={{ background: "#7dd3fc" }} />
                Winds by height
              </span>
            )}
            {!spotlight && !isGlobeMode && !spaceTime && sim && (
              <span
                className="legend-item"
                title="The three tracking sensors, linked to the climbing vehicle and then the debris cloud: the telemetry downlink (dashes), the range radar (its beam fanned on the ground) and the infrared satellite in geostationary orbit (the beam from above). Switch one off under Tracking sensors: it reads NO TRACK and the plan, re-run without it, widens its volumes. The sites are representative; the fusion uses each sensor's accuracy, not where it is."
              >
                <span className="legend-dot" style={{ background: "#2dd4bf" }} />
                Tracking sensors
              </span>
            )}
            {!spaceTime && !spotlight && sim?.scenario.scenario_id === "starship_flight7" && (
              <span
                className="legend-item"
                role="button"
                style={{ cursor: "pointer" }}
                onClick={() => setRecordOpen((o) => !o)}
                title={`What the FAA closed on 16 January 2025: a ribbon from the Bahamas to just east of St. Martin and a triangle south of Key West, every level, for about 86 minutes (ProPublica's map data). Click to ${recordOpen ? "fold" : "show"} the comparison.`}
              >
                <span className="legend-dot" style={{ background: "#a78bfa" }} />
                What the FAA closed
              </span>
            )}
            {!spaceTime && sim?.debris_footprint && sim.debris_footprint.impacts.length > 0 && (
              <span
                className="legend-item"
                title="Where surviving fragments reach the surface, every simulated fragment: it fills in as they land, brighter where more come down close together"
              >
                <span
                  className="legend-dot"
                  style={{ background: "radial-gradient(circle, #fde68a 0%, #f97316 45%, rgba(249, 115, 22, 0) 100%)" }}
                />
                Debris footprint
              </span>
            )}
            {!spaceTime && sim && sim.debris_frames.some((f) => f.points.length > 0) && (
              <span
                className="legend-item"
                title={
                  `Each piece by its size, heaviest to lightest: ${sizeLabels(sim.scenario.event_type).join(", ")}. ` +
                  "Pieces glow white to red while hot and take their size's colour as they cool. Each drawn piece leaves a 10-minute trail, and every simulated piece leaves a dot where it lands. " +
                  "Heavy pieces keep their speed and land first, furthest down the track; light ones stop short, stay up longest and drift with the wind." +
                  (sim.scenario.event_type === "launch_anomaly" ? " White, ringed: the intact engines, which fly furthest." : "")
                }
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                  {SIZE_HEX.map((c, i) => (
                    <span key={c} className="legend-dot" style={{ background: c, width: 8 - i * 1.3, height: 8 - i * 1.3 }} />
                  ))}
                </span>
                Debris by size
              </span>
            )}
            {!spaceTime && sim?.debris_footprint && sim.debris_footprint.impacts.length >= 20 && (
              <span
                className="legend-item"
                title={
                  "Where 99% of the pieces that land within the hour come down, for ships and anyone below, in force from the first touchdown until 99% are down. Every piece counts: even the lightest hit at up to ~25 m/s." +
                  (sim.engine_metrics.engine_used === "surrogate"
                    ? " With the ML engine it comes from its 600-fragment preview, which leaves out each fragment's own wind error, so it is smaller than the Monte Carlo's: use Monte Carlo for a hazard area to issue."
                    : "")
                }
              >
                <span
                  className="legend-line"
                  style={{ background: "repeating-linear-gradient(90deg, #facc15 0 4px, transparent 4px 7px)" }}
                />
                Surface hazard area
              </span>
            )}
            {nearMisses && nearMisses.length > 0 && !isGlobeMode && !spaceTime && (
              <span
                className="legend-item"
                title="Where a flight on its filed route would have come within 5 NM and 1,000 ft of debris, on a Monte Carlo run the plan never saw. Click one, or pick it in Results, to play it."
              >
                <span className="legend-ring" style={{ borderColor: "#f87171", background: "rgba(248, 113, 113, 0.3)" }} />
                Near-miss on a filed route
              </span>
            )}
            </>
          )}
          {watchTrack && !spotlight && (
            <span className="legend-item" title="Every pass it flies in its reentry window; it can come down on any of them">
              <span className="legend-line" />
              Passes in its reentry window
            </span>
          )}
          {isGlobeMode && breakupCloud && !spotlight && (
            <span className="legend-item" title="Fragments of the breakup still in orbit, and the orbit it happened in">
              <span className="legend-dot" style={{ background: "#fb923c" }} />
              Breakup fragments
            </span>
          )}
          {isGlobeMode && conjunctions && !spotlight && (
            <span className="legend-item" title="Where each close approach happens, by its chance of collision">
              <span className="legend-ring" style={{ borderColor: "#ef4444" }} />
              <span className="legend-ring" style={{ borderColor: "#fbbf24" }} />
              <span className="legend-ring" style={{ borderColor: "#10b981" }} />
              Close approaches
            </span>
          )}
          {isGlobeMode && showSpaceLayer && (
            <>
              <span className="legend-item">
                <span className="legend-dot" style={{ background: "#22d3ee" }} />
                Satellites
              </span>
              <span className="legend-item">
                <span className="legend-dot" style={{ background: "#fb7185" }} />
                Tracked debris
              </span>
              <span
                className="legend-item"
                title="Objects in the Earth's shadow are dimmed, and so are the parts of their orbits that cross it. In low orbit that starts about 20 degrees past sunset: a satellite overhead after dark is still in sunlight."
              >
                <span className="legend-dot" style={{ background: "#4a5476" }} />
                In Earth's shadow
              </span>
            </>
          )}
          {isGlobeMode && (
            <span
              className="legend-item nowrap"
              title={`Night side of the globe at its clock. It darkens gradually from a low sun through sunset and twilight to full night, when the sun is 18 degrees below the horizon. ${
                opensUtc ? "T+0 is the object's nominal reentry time." : "T+0 is when the app was opened."
              }`}
            >
              <span className="legend-swatch night" />
              Night at {fmtUtc(new Date(globeClockMs).toISOString())}
            </span>
          )}
        </div>
      )}

      {/* Annotated Milestone Playback Bar */}
      <PlaybackBar
        currentTimeMin={currentTimeMin}
        isPlaying={isPlaying}
        speed={speed}
        sim={sim}
        onTogglePlay={() => setIsPlaying((p) => !p)}
        onReset={handleReplayBreakup}
        onSeek={(t) => {
          stopClimb();
          setIsPlaying(false);
          setCurrentTimeMin(t);
        }}
        countdownSec={ascentSec}
        spaceClockMs={spaceMode ? globeClockMs : null}
        onChangeSpeed={setSpeed}
      />

      {error && (
        <div
          className="glass-panel"
          style={{
            position: "absolute",
            top: 58,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 40,
            padding: "8px 14px",
            borderColor: "rgba(239, 68, 68, 0.55)",
            color: "#fca5a5",
          }}
        >
          {error}
        </div>
      )}

      {notamOpen && (
        <NotamModal
          notam={notamData}
          loading={notamLoading}
          sim={sim}
          topConjunction={topConjunction}
          authoritySummary={
            authorityGateMode
              ? "Each band reopens only after controller approval"
              : "Bands reopen automatically once their Pc is below the target"
          }
          breakupAltKm={request.breakup_alt_km}
          onClose={() => setNotamOpen(false)}
        />
      )}

      {validationOpen && (
        <ValidationModal
          validation={validationData}
          loading={validationLoading}
          sim={sim}
          onClose={() => setValidationOpen(false)}
        />
      )}

      {hotkeysOpen && <HotkeysModal onClose={() => setHotkeysOpen(false)} />}
    </div>
  );
};

export default App;
