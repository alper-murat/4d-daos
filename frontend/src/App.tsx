import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  fetchNotam,
  fetchSurrogateValidation,
  runSimulation,
} from "./api";
import { AnalyticsPanel } from "./components/AnalyticsPanel";
import { CameraDock } from "./components/CameraDock";
import { ControlPanel } from "./components/ControlPanel";
import { HotkeysModal } from "./components/HotkeysModal";
import { MapViewport, type CameraCommand, type MapTheme } from "./components/MapViewport";
import { NotamModal } from "./components/NotamModal";
import { PlaybackBar } from "./components/PlaybackBar";
import { TopCommandBar } from "./components/TopCommandBar";
import { ValidationModal } from "./components/ValidationModal";
import { VerticalProfilePanel } from "./components/VerticalProfilePanel";
import {
  mapApiSpaceObjects,
  SPACE_CATALOG,
  type SpaceObject,
} from "./utils/spaceOrbits";
import type {
  ConjunctionAlert,
  GlobalPlaneTuple,
  NotamResponse,
  ScenarioId,
  SimulationRequest,
  SimulationResponse,
  SurrogateValidationResponse,
  ViewMode,
} from "./types";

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
};

const DEMO_STEPS = [
  {
    title: "1 / 3 · The Problem: Monolithic Static Closures",
    body: "Conventional NOTAMs lock the entire column SFC–FL450 for 60 minutes, blocking commercial corridors regardless of altitude or time.",
  },
  {
    title: "2 / 3 · The 4D Unlock: Top-Down Reopening",
    body: "At T+36m, upper cruise bands (FL360–FL450) have reopened. Jets fly safely overhead while debris descends through lower altitudes.",
  },
  {
    title: "3 / 3 · Real-Time Conformal AI (< 15 ms)",
    body: "Under strong jet-stream shear (1.8×) and high uncertainty (1.9×) at strict Pc < 10⁻⁸, the ML surrogate expands conformal margins live.",
  },
];

export const App: React.FC = () => {
  const [request, setRequest] = useState<SimulationRequest>(DEFAULT_REQUEST);
  const [sim, setSim] = useState<SimulationResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<ViewMode>("daos");
  const [currentTimeMin, setCurrentTimeMin] = useState<number>(8.0);
  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const [speed, setSpeed] = useState<number>(3);
  const [selectedCallsign, setSelectedCallsign] = useState<string | null>(null);

  const [leftOpen, setLeftOpen] = useState<boolean>(true);
  const [rightOpen, setRightOpen] = useState<boolean>(true);
  const [showVerticalRadar, setShowVerticalRadar] = useState<boolean>(false);
  const [demoStep, setDemoStep] = useState<number | null>(null);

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

  // Live CelesTrak Space Catalog & Conjunction Alert
  const [spaceCatalog, setSpaceCatalog] = useState<SpaceObject[]>(SPACE_CATALOG);
  const [spaceStats, setSpaceStats] = useState<{ count: number; source: string }>({
    count: SPACE_CATALOG.length,
    source: "cached-gp-catalog",
  });
  const [conjunctionAlert, setConjunctionAlert] = useState<ConjunctionAlert | null>(null);

  // Human-in-the-Loop ANSP Authority Release Gate
  const [authorityGateMode, setAuthorityGateMode] = useState<boolean>(false);
  const [bandHoldExtraMin, setBandHoldExtraMin] = useState<Record<string, number>>({});
  const [approvedBands, setApprovedBands] = useState<Record<string, boolean>>({});

  // Follow-Flight Chase Cam, Conformal AI Validation Proof & Hotkey Guide
  const [followFlight, setFollowFlight] = useState<boolean>(false);
  const [validationOpen, setValidationOpen] = useState<boolean>(false);
  const [validationData, setValidationData] = useState<SurrogateValidationResponse | null>(null);
  const [validationLoading, setValidationLoading] = useState<boolean>(false);
  const [hotkeysOpen, setHotkeysOpen] = useState<boolean>(false);

  // Live Sensor Fusion feeds (adjusts conformal safety envelope)
  const [sensors, setSensors] = useState<{
    operatorTelemetry: boolean;
    primaryRadar: boolean;
    spaceIr: boolean;
  }>({
    operatorTelemetry: true,
    primaryRadar: true,
    spaceIr: true,
  });

  // Playable Orbital Conjunction Avoidance (PDAM Δv Burn)
  const [pdamManeuvers, setPdamManeuvers] = useState<
    Record<
      string,
      { deltaVMs: number; altBoostKm: number; phaseShiftDeg: number; fuelKg: number }
    >
  >({});

  // Live Band Reopened HUD toast
  const [reopenToast, setReopenToast] = useState<string | null>(null);
  const prevTimeRef = useRef<number>(8.0);

  const [notamOpen, setNotamOpen] = useState<boolean>(false);
  const [notamData, setNotamData] = useState<NotamResponse | null>(null);
  const [notamLoading, setNotamLoading] = useState<boolean>(false);

  const abortRef = useRef<AbortController | null>(null);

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

  useEffect(() => {
    if (!selectedCallsign) setFollowFlight(false);
  }, [selectedCallsign]);

  // Global keyboard shortcuts (Space, 1/2/3, H, F, G, S, A, C, Escape)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Leave browser/OS shortcuts (Cmd+C, Ctrl+F, Cmd+1 …) alone
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // Only real text entry swallows hotkeys; a focused slider or checkbox must not
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        const nonTextInputTypes = ["range", "checkbox", "radio", "button", "submit", "reset", "color"];
        const isTextEntry =
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable ||
          (tag === "INPUT" && !nonTextInputTypes.includes((target as HTMLInputElement).type));
        if (isTextEntry) return;
      }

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
      } else if (e.key.toLowerCase() === "f") {
        handleToggleFocus();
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
  }, [handleToggleHorizon, handleToggleFocus, selectedCallsign]);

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

  // Smooth 60fps animation loop for 4D playback
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dtSec = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      setCurrentTimeMin((prev) => {
        const next = prev + dtSec * speed * 0.9;
        return next > 60 ? 0 : next;
      });
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, speed]);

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
    if (crossed) {
      setReopenToast(
        `${crossed.band_label} REOPENED · Corridor cleared at T+${crossed.reopen_min}m`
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
    setBandHoldExtraMin({});
    setApprovedBands({});
    setPdamManeuvers({});
    setCurrentTimeMin(6.0);
    setRequest((prev) => ({
      ...prev,
      scenario_id: scenarioId,
      custom_breakup_lat: undefined,
      custom_breakup_lon: undefined,
      custom_heading_deg: undefined,
      engine:
        scenarioId === "custom_global" || scenarioId === "cape_canaveral_abort"
          ? "monte_carlo"
          : "surrogate",
      breakup_alt_km:
        scenarioId === "caribbean_breakup"
          ? 68.0
          : scenarioId === "cape_canaveral_abort"
          ? 62.0
          : 72.0,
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
      engine: "monte_carlo",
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
    if (stepIdx === null) {
      setShowVerticalRadar(false);
      setViewMode("daos");
      setRequest((prev) => ({
        ...DEFAULT_REQUEST,
        scenario_id:
          prev.scenario_id === "custom_global" ? "caribbean_breakup" : prev.scenario_id,
        breakup_alt_km: prev.scenario_id === "iberian_reentry" ? 72.0 : 68.0,
      }));
      setIsPlaying(true);
      return;
    }
    if (stepIdx === 0) {
      setViewMode("static");
      setShowVerticalRadar(false);
      setIsPlaying(false);
      setCurrentTimeMin(10.0);
      setRequest((prev) => ({
        ...prev,
        scenario_id:
          prev.scenario_id === "custom_global" ? "caribbean_breakup" : prev.scenario_id,
        custom_breakup_lat: undefined,
        custom_breakup_lon: undefined,
        engine: "surrogate",
        wind_speed_multiplier: 1.0,
        wind_dir_offset_deg: 0.0,
        uncertainty_scale: 1.0,
        risk_threshold_pc: 1e-7,
      }));
    } else if (stepIdx === 1) {
      setViewMode("daos");
      setShowVerticalRadar(true);
      setIsPlaying(false);
      setCurrentTimeMin(36.0);
      setRequest((prev) => ({
        ...prev,
        engine: "surrogate",
        wind_speed_multiplier: 1.0,
        uncertainty_scale: 1.0,
        risk_threshold_pc: 1e-7,
      }));
    } else if (stepIdx === 2) {
      setViewMode("compare");
      setShowVerticalRadar(true);
      setIsPlaying(true);
      setCurrentTimeMin(14.0);
      setRequest((prev) => ({
        ...prev,
        engine: "surrogate",
        wind_speed_multiplier: 1.8,
        uncertainty_scale: 1.9,
        risk_threshold_pc: 1e-8,
      }));
    }
  }, []);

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

  const { heldBandIds, pendingBand, adjustedSavings } = useMemo(() => {
    if (!sim) {
      return { heldBandIds: [] as string[], pendingBand: null, adjustedSavings: undefined };
    }
    const held: string[] = [];
    let firstPending: { band_id: string; band_label: string; reopen_min: number } | null = null;
    let extraHoldFactor = 0;

    for (const band of sim.band_reopen_schedule) {
      if (band.first_active_min === null) continue;
      const extra = bandHoldExtraMin[band.band_id] ?? 0;
      const effectiveReopen = Math.min(60, band.reopen_min + extra);
      const isPending =
        authorityGateMode &&
        currentTimeMin >= effectiveReopen &&
        !approvedBands[band.band_id];
      const isExtraHolding = extra > 0 && currentTimeMin >= band.reopen_min && currentTimeMin < effectiveReopen;

      if (isPending || isExtraHolding) {
        held.push(band.band_id);
      }
      if (isPending && !firstPending) {
        firstPending = {
          band_id: band.band_id,
          band_label: band.band_label,
          reopen_min: effectiveReopen,
        };
      }
      if (extra > 0 || isPending) {
        extraHoldFactor += Math.min(0.18, (extra + (isPending ? 8 : 0)) / 100);
      }
    }

    const scale = Math.max(0.55, 1 - extraHoldFactor);
    const hasOverride = extraHoldFactor > 0;
    const adj = hasOverride
      ? {
          pct: Number((sim.economics.volume_hours_saved_pct * scale).toFixed(1)),
          usd: Math.round(sim.economics.total_economic_savings_usd * scale),
          delayMin: Math.round(sim.economics.delay_minutes_saved * scale),
        }
      : undefined;

    return { heldBandIds: held, pendingBand: firstPending, adjustedSavings: adj };
  }, [sim, authorityGateMode, bandHoldExtraMin, approvedBands, currentTimeMin]);

  const handleApproveBand = useCallback((bandId: string) => {
    setApprovedBands((prev) => ({ ...prev, [bandId]: true }));
  }, []);

  const handleHoldBand = useCallback((bandId: string) => {
    setBandHoldExtraMin((prev) => ({
      ...prev,
      [bandId]: (prev[bandId] ?? 0) + 10,
    }));
    setApprovedBands((prev) => {
      const next = { ...prev };
      delete next[bandId];
      return next;
    });
  }, []);

  const handleToggleSensor = useCallback(
    (key: "operatorTelemetry" | "primaryRadar" | "spaceIr") => {
      setSensors((prev) => {
        const next = { ...prev, [key]: !prev[key] };
        const activeCount =
          (next.operatorTelemetry ? 1 : 0) +
          (next.primaryRadar ? 1 : 0) +
          (next.spaceIr ? 1 : 0);
        const targetScale =
          activeCount === 3
            ? 1.0
            : activeCount === 2
            ? 1.45
            : activeCount === 1
            ? 1.95
            : 2.45;
        setRequest((r) => ({ ...r, uncertainty_scale: targetScale }));
        return next;
      });
    },
    []
  );

  const sensorLockFactor = useMemo(() => {
    const allLocked =
      sensors.operatorTelemetry && sensors.primaryRadar && sensors.spaceIr;
    if (!allLocked) return 1.06;
    return Number((1 + 0.14 * Math.max(0, 1 - currentTimeMin / 14)).toFixed(3));
  }, [sensors, currentTimeMin]);

  const { effectiveSpaceCatalog, pdamGhostObjects } = useMemo(() => {
    const maneuverIds = Object.keys(pdamManeuvers);
    if (maneuverIds.length === 0) {
      return { effectiveSpaceCatalog: spaceCatalog, pdamGhostObjects: [] as SpaceObject[] };
    }
    const ghosts: SpaceObject[] = [];
    const updated = spaceCatalog.map((obj) => {
      const burn = pdamManeuvers[obj.id];
      if (!burn) return obj;
      ghosts.push(obj);
      return {
        ...obj,
        altKm: obj.altKm + burn.altBoostKm,
        phase0Deg: (obj.phase0Deg + burn.phaseShiftDeg) % 360,
        riskNote: `PDAM Burn Active (+${burn.deltaVMs.toFixed(1)} m/s Δv · Orbit Raised +${burn.altBoostKm} km · ${burn.fuelKg} kg propellant)`,
      };
    });
    return { effectiveSpaceCatalog: updated, pdamGhostObjects: ghosts };
  }, [spaceCatalog, pdamManeuvers]);

  const handleExecutePdamBurn = useCallback((assetId: string) => {
    setPdamManeuvers((prev) => {
      if (prev[assetId]) {
        const next = { ...prev };
        delete next[assetId];
        return next;
      }
      return {
        ...prev,
        [assetId]: {
          deltaVMs: 0.5,
          altBoostKm: 34,
          phaseShiftDeg: 18,
          fuelKg: 4.2,
        },
      };
    });
  }, []);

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
        showGlobalPlanes={showGlobalPlanes}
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
        showSpaceLayer={showSpaceLayer}
        onGlobeModeChange={setIsGlobeMode}
        spaceCatalog={effectiveSpaceCatalog}
        followFlight={followFlight}
        onStopFollowFlight={() => setFollowFlight(false)}
        heldBandIds={heldBandIds}
        onConjunctionChange={setConjunctionAlert}
        sensorLockFactor={sensorLockFactor}
        pdamGhostObjects={pdamGhostObjects}
      />

      {/* Unified 48px Top Command Bar */}
      <TopCommandBar
        scenarioId={request.scenario_id}
        customLat={request.custom_breakup_lat}
        customLon={request.custom_breakup_lon}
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
        onToggleDemo={() => applyDemoStep(demoStep === null ? 0 : null)}
        onToggleFocus={handleToggleFocus}
        onOpenHotkeys={() => setHotkeysOpen(true)}
      />

      {/* Zen Focus Mode Mini KPI Pill (when both sidebars are hidden) */}
      {focusMode && sim && (
        <div className="zen-kpi-pill glass-panel mono">
          <span style={{ color: "#22c55e", fontWeight: 600 }}>
            {sim.economics.volume_hours_saved_pct}% SAVED
          </span>
          <span style={{ color: "#f4f4f5", fontWeight: 600 }}>
            ${sim.economics.total_economic_savings_usd.toLocaleString()}
          </span>
          <span style={{ color: "#a1a1aa" }}>
            {sim.economics.flights_kept_operational}/{sim.economics.static_blocked_flights} flights
          </span>
          <span style={{ color: "#d4d4d8" }}>
            Pc {sim.economics.max_aircraft_risk_pc.toExponential(1)}
          </span>
        </div>
      )}

      {/* Live Band Reopened HUD Toast or ANSP Authority Release Gate */}
      {pendingBand && !dropPinMode ? (
        <div className="reopen-toast" style={{ pointerEvents: "auto", gap: 10 }}>
          <span className="status-dot" style={{ width: 6, height: 6, background: "#eab308" }} />
          <span className="mono">
            {pendingBand.band_label} READY (Pc &lt; target)
          </span>
          <button
            className="speed-pill active"
            style={{ color: "#86efac", borderColor: "rgba(34,197,94,0.4)" }}
            onClick={() => handleApproveBand(pendingBand.band_id)}
          >
            Approve Release
          </button>
          <button
            className="speed-pill"
            onClick={() => handleHoldBand(pendingBand.band_id)}
          >
            Hold +10m
          </button>
        </div>
      ) : (
        reopenToast &&
        !dropPinMode && (
          <div className="reopen-toast">
            <span className="status-dot" style={{ width: 6, height: 6, background: "#22c55e" }} />
            <span className="mono">{reopenToast}</span>
          </div>
        )
      )}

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
            Click anywhere on Earth to trigger a live 4D-DAOS breakup simulation (Esc to cancel)
          </span>
          <button
            className="rail-collapse-btn"
            onClick={() => setDropPinMode(false)}
            title="Cancel Pin Mode"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Guided Demo Tour Caption Card */}
      {demoStep !== null && !dropPinMode && (
        <div className="demo-tour-banner glass-panel">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontWeight: 600, color: "#f4f4f5", fontSize: 12 }}>
              {DEMO_STEPS[demoStep].title}
            </span>
            <button
              className="rail-collapse-btn"
              onClick={() => applyDemoStep(null)}
              title="Exit Tour"
            >
              <X size={12} />
            </button>
          </div>
          <div style={{ fontSize: 11.5, color: "#cbd5e1", lineHeight: 1.45 }}>
            {DEMO_STEPS[demoStep].body}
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
              {DEMO_STEPS.map((_, idx) => (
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
                demoStep < DEMO_STEPS.length - 1
                  ? applyDemoStep(demoStep + 1)
                  : applyDemoStep(null)
              }
            >
              {demoStep < DEMO_STEPS.length - 1 ? "Next" : "Finish"} <ChevronRight size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Left Control Rail (Collapsible) */}
      {leftOpen ? (
        <ControlPanel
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
      {rightOpen ? (
        <AnalyticsPanel
          sim={sim}
          currentTimeMin={currentTimeMin}
          selectedCallsign={selectedCallsign}
          onSelectCallsign={setSelectedCallsign}
          followFlight={followFlight}
          onToggleFollowFlight={() => setFollowFlight((f) => !f)}
          onOpenValidation={handleOpenValidation}
          adjustedSavings={adjustedSavings}
          onOpenNotam={handleOpenNotam}
          onCollapse={() => setRightOpen(false)}
        />
      ) : (
        <button
          className="rail-reopen-btn right glass-panel"
          onClick={() => setRightOpen(true)}
        >
          <PanelRightOpen size={13} color="#a1a1aa" />
          <span>Impact</span>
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

      {/* Orbital Globe Telemetry Badge + Playable PDAM Maneuver */}
      {isGlobeMode && !reopenToast && !pendingBand && !dropPinMode && (
        <div
          className="space-regime-badge glass-panel mono"
          style={{
            pointerEvents: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <span>
            {conjunctionAlert
              ? `ORBITAL GLOBE · CDM: ${conjunctionAlert.assetId} ${conjunctionAlert.missDistanceKm} km · ${conjunctionAlert.status}`
              : `ORBITAL GLOBE · ${spaceStats.count} LEO OBJECTS · ${spaceStats.source.toUpperCase()}`}
          </span>
          {(conjunctionAlert || Object.keys(pdamManeuvers).length > 0) && (
            <button
              className={`speed-pill ${Object.keys(pdamManeuvers).length > 0 ? "active" : ""}`}
              style={{
                fontSize: 9.5,
                color: Object.keys(pdamManeuvers).length > 0 ? "#86efac" : "#fde047",
                borderColor:
                  Object.keys(pdamManeuvers).length > 0
                    ? "rgba(34,197,94,0.4)"
                    : "rgba(234,179,8,0.45)",
              }}
              onClick={() => {
                const targetId =
                  Object.keys(pdamManeuvers)[0] ?? conjunctionAlert?.assetId;
                if (targetId) handleExecutePdamBurn(targetId);
              }}
              title="Simulate +0.5 m/s Orbital Debris Avoidance Burn (PDAM) and show pre-burn ghost orbit"
            >
              {Object.keys(pdamManeuvers).length > 0
                ? "PDAM Active (4.2 kg) · Reset"
                : "PDAM +0.5 m/s"}
            </button>
          )}
        </div>
      )}

      {/* Bottom Legend Strip */}
      {!showVerticalRadar && (
        <div
          className="map-legend glass-panel"
          style={{ left: leftOpen ? 296 : 10 }}
        >
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "#10b981" }} />
            4D-Clear
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "#fbbf24" }} />
            4D Rerouted
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "#ef4444" }} />
            Static Blocked
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "#7dd3fc" }} />
            World Live ADS-B
          </span>
          {isGlobeMode && showSpaceLayer && (
            <>
              <span className="legend-item">
                <span className="legend-dot" style={{ background: "#22d3ee" }} />
                LEO Satellites
              </span>
              <span className="legend-item">
                <span className="legend-dot" style={{ background: "#fb7185" }} />
                Orbital Debris
              </span>
            </>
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
        onReset={() => setCurrentTimeMin(0)}
        onSeek={(t) => {
          setIsPlaying(false);
          setCurrentTimeMin(t);
        }}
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
          conjunctionAlert={conjunctionAlert}
          authoritySummary={
            authorityGateMode
              ? "ANSP Human-in-the-Loop Release Gate (Active)"
              : "Automated Pc < Threshold Top-Down Release Schedule"
          }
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
