import React from "react";
import {
  Activity,
  BookOpen,
  Crosshair,
  Eye,
  Focus,
  Globe,
  HelpCircle,
  Hourglass,
  MapPin,
  Maximize2,
  Minimize2,
  Plane,
  Satellite,
} from "lucide-react";
import type { ScenarioId, ViewMode } from "../types";

interface TopCommandBarProps {
  scenarioId: ScenarioId;
  customLat?: number;
  customLon?: number;
  /** Name of the watchlist object whose final pass is planned */
  trackedName?: string;
  viewMode: ViewMode;
  showGlobalPlanes: boolean;
  globalShownCount: number;
  dropPinMode: boolean;
  showVerticalRadar: boolean;
  isHorizon: boolean;
  isSpaceTime: boolean;
  isGlobeMode: boolean;
  showSpaceLayer: boolean;
  demoActive: boolean;
  focusMode: boolean;
  spotlight: boolean;
  onScenarioChange: (id: ScenarioId) => void;
  onViewModeChange: (mode: ViewMode) => void;
  onToggleGlobalPlanes: () => void;
  onZoomWorld: () => void;
  onToggleSpaceLayer: () => void;
  onToggleDropPin: () => void;
  onToggleVerticalRadar: () => void;
  onToggleHorizon: () => void;
  onToggleSpaceTime: () => void;
  onToggleDemo: () => void;
  onToggleFocus: () => void;
  onToggleSpotlight: () => void;
  onOpenHotkeys: () => void;
}

const SCENARIO_TABS: [ScenarioId, string, string][] = [
  ["caribbean_breakup", "Caribbean", "Launch anomaly: booster breakup over the Caribbean"],
  ["starship_flight7", "Flight 7", "Replay: Starship Flight 7 (16 Jan 2025) from its public telemetry, in that hour's winds"],
  ["starship_flight8", "Flight 8", "Replay: Starship Flight 8 (6 Mar 2025), broken up at 131 km over the Florida Straits, from its public telemetry"],
  ["iberian_reentry", "Iberia", "Uncontrolled reentry: decaying upper stage over Spain"],
  ["cape_canaveral_abort", "Cape", "Launch anomaly: ascent abort off Cape Canaveral"],
];

const VIEW_TABS: [ViewMode, string, string][] = [
  ["daos", "Dynamic", "Closures limited by time and altitude (1)"],
  ["static", "Static", "Conventional full-height closure for the whole hour (2)"],
  ["compare", "Compare", "Both overlaid (3)"],
];

const IconButton: React.FC<{
  title: string;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}> = ({ title, active, onClick, children }) => (
  <button
    className={`icon-btn ${active ? "on" : ""}`}
    onClick={onClick}
    title={title}
    aria-label={title}
    aria-pressed={active}
  >
    {children}
  </button>
);

export const TopCommandBar: React.FC<TopCommandBarProps> = ({
  scenarioId,
  customLat,
  customLon,
  trackedName,
  viewMode,
  showGlobalPlanes,
  globalShownCount,
  dropPinMode,
  showVerticalRadar,
  isSpaceTime,
  onToggleSpaceTime,
  isHorizon,
  isGlobeMode,
  showSpaceLayer,
  demoActive,
  focusMode,
  spotlight,
  onScenarioChange,
  onViewModeChange,
  onToggleGlobalPlanes,
  onZoomWorld,
  onToggleSpaceLayer,
  onToggleDropPin,
  onToggleVerticalRadar,
  onToggleHorizon,
  onToggleDemo,
  onToggleFocus,
  onToggleSpotlight,
  onOpenHotkeys,
}) => {
  const isCustom = scenarioId === "custom_global" && customLat !== undefined && customLon !== undefined;

  return (
    <header className="top-command-bar">
      <div className="cmd-zone">
        <span className="cmd-brand">4D-DAOS</span>
        <div className="segmented">
          {SCENARIO_TABS.map(([id, label, hint]) => (
            <button
              key={id}
              className={`seg ${scenarioId === id ? "on" : ""}`}
              onClick={() => onScenarioChange(id)}
              title={hint}
            >
              {label}
            </button>
          ))}
          {isCustom && (
            <span className="seg on mono" title="Breakup placed on the map">
              <MapPin size={11} />
              {customLat.toFixed(1)}°, {customLon.toFixed(1)}°
            </span>
          )}
          {scenarioId === "tracked_reentry" && trackedName && (
            <span className="seg on" title="Final pass of a tracked object, from the Reentries tab">
              <Satellite size={11} />
              {trackedName}
            </span>
          )}
        </div>
      </div>

      <div className="segmented">
        {VIEW_TABS.map(([mode, label, title]) => (
          <button
            key={mode}
            className={`seg ${viewMode === mode ? (mode === "static" ? "on static" : "on") : ""}`}
            onClick={() => onViewModeChange(mode)}
            title={title}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="cmd-zone">
        <div className="icon-group">
          <IconButton
            title={
              globalShownCount > 0
                ? `Live world traffic (${globalShownCount.toLocaleString()} shown)`
                : "Live world traffic"
            }
            active={showGlobalPlanes}
            onClick={onToggleGlobalPlanes}
          >
            <Plane size={14} />
          </IconButton>
          <IconButton title="Satellites and tracked debris (S)" active={showSpaceLayer} onClick={onToggleSpaceLayer}>
            <Satellite size={14} />
          </IconButton>
        </div>
        <div className="icon-group">
          <IconButton title="Globe (G)" active={isGlobeMode} onClick={onZoomWorld}>
            <Globe size={14} />
          </IconButton>
          <IconButton title="Side-on view (H)" active={isHorizon} onClick={onToggleHorizon}>
            <Eye size={14} />
          </IconButton>
          <IconButton
            title={isGlobeMode ? "Space-time view (T): not on the globe" : "Space-time view: height is time (T)"}
            active={isSpaceTime && !isGlobeMode}
            onClick={onToggleSpaceTime}
          >
            <Hourglass size={14} />
          </IconButton>
          <IconButton title="Altitude profile" active={showVerticalRadar} onClick={onToggleVerticalRadar}>
            <Activity size={14} />
          </IconButton>
        </div>
        <div className="icon-group">
          <IconButton
            title={spotlight ? "Show traffic and labels (D)" : "Spotlight the closures (D)"}
            active={spotlight}
            onClick={onToggleSpotlight}
          >
            <Focus size={14} />
          </IconButton>
          <IconButton title="Place a breakup on the map" active={dropPinMode} onClick={onToggleDropPin}>
            <Crosshair size={14} />
          </IconButton>
          <button
            className={`icon-btn labelled ${demoActive ? "on" : ""}`}
            onClick={onToggleDemo}
            title={demoActive ? "Exit tour" : "Guided tour"}
            aria-pressed={demoActive}
          >
            <BookOpen size={14} />
            <span>{demoActive ? "Exit tour" : "Tour"}</span>
          </button>
          <IconButton title={focusMode ? "Show panels (F)" : "Hide panels (F)"} active={focusMode} onClick={onToggleFocus}>
            {focusMode ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </IconButton>
          <IconButton title="Keyboard shortcuts (?)" onClick={onOpenHotkeys}>
            <HelpCircle size={14} />
          </IconButton>
        </div>
      </div>
    </header>
  );
};
