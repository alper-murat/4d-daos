import React from "react";
import {
  Activity,
  Crosshair,
  Eye,
  Globe,
  HelpCircle,
  Layers3,
  MapPin,
  Maximize2,
  Minimize2,
  Radar,
  Satellite,
  ShieldBan,
  BookOpen,
  SplitSquareHorizontal,
} from "lucide-react";
import type { ScenarioId, ViewMode } from "../types";

interface TopCommandBarProps {
  scenarioId: ScenarioId;
  customLat?: number;
  customLon?: number;
  viewMode: ViewMode;
  showGlobalPlanes: boolean;
  globalShownCount: number;
  dropPinMode: boolean;
  showVerticalRadar: boolean;
  isHorizon: boolean;
  isGlobeMode: boolean;
  showSpaceLayer: boolean;
  demoActive: boolean;
  focusMode: boolean;
  onScenarioChange: (id: ScenarioId) => void;
  onViewModeChange: (mode: ViewMode) => void;
  onToggleGlobalPlanes: () => void;
  onZoomWorld: () => void;
  onToggleSpaceLayer: () => void;
  onToggleDropPin: () => void;
  onToggleVerticalRadar: () => void;
  onToggleHorizon: () => void;
  onToggleDemo: () => void;
  onToggleFocus: () => void;
  onOpenHotkeys: () => void;
}

export const TopCommandBar: React.FC<TopCommandBarProps> = ({
  scenarioId,
  customLat,
  customLon,
  viewMode,
  showGlobalPlanes,
  globalShownCount,
  dropPinMode,
  showVerticalRadar,
  isHorizon,
  isGlobeMode,
  showSpaceLayer,
  demoActive,
  focusMode,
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
  onOpenHotkeys,
}) => {
  return (
    <header className="top-command-bar">
      {/* Left Zone: Brand + Scenario Pills */}
      <div className="cmd-zone">
        <div className="cmd-brand">
          <Radar size={14} color="#e4e4e7" />
          <span>4D-DAOS</span>
        </div>

        <div className="cmd-pill-group">
          <button
            className={`mode-btn ${scenarioId === "caribbean_breakup" ? "active-compare" : ""}`}
            onClick={() => onScenarioChange("caribbean_breakup")}
          >
            Caribbean
          </button>
          <button
            className={`mode-btn ${scenarioId === "iberian_reentry" ? "active-compare" : ""}`}
            onClick={() => onScenarioChange("iberian_reentry")}
          >
            Iberia
          </button>
          <button
            className={`mode-btn ${scenarioId === "cape_canaveral_abort" ? "active-compare" : ""}`}
            onClick={() => onScenarioChange("cape_canaveral_abort")}
          >
            Cape
          </button>
          {scenarioId === "custom_global" && customLat !== undefined && customLon !== undefined && (
            <span
              className="mode-btn active-daos mono"
              style={{ cursor: "default", fontSize: 10.5 }}
            >
              <MapPin size={11} />
              {customLat.toFixed(1)}°, {customLon.toFixed(1)}°
            </span>
          )}
        </div>
      </div>

      {/* Center Zone: View Mode Toggle (Hotkeys 1/2/3) */}
      <div className="cmd-pill-group">
        <button
          className={`mode-btn ${viewMode === "daos" ? "active-daos" : ""}`}
          onClick={() => onViewModeChange("daos")}
          title="Closures limited by time and altitude (1)"
        >
          {viewMode === "daos" ? (
            <span className="status-dot" style={{ background: "#22c55e" }} />
          ) : (
            <Layers3 size={13} />
          )}
          <span>Dynamic</span>
        </button>
        <button
          className={`mode-btn ${viewMode === "static" ? "active-static" : ""}`}
          onClick={() => onViewModeChange("static")}
          title="Conventional full-height closure for the whole hour (2)"
        >
          {viewMode === "static" ? (
            <span className="status-dot" style={{ background: "#ef4444" }} />
          ) : (
            <ShieldBan size={13} />
          )}
          <span>Static</span>
        </button>
        <button
          className={`mode-btn ${viewMode === "compare" ? "active-compare" : ""}`}
          onClick={() => onViewModeChange("compare")}
          title="Overlay both (3)"
        >
          {viewMode === "compare" ? (
            <span className="status-dot" style={{ background: "#eab308" }} />
          ) : (
            <SplitSquareHorizontal size={13} />
          )}
          <span>Compare</span>
        </button>
      </div>

      {/* Right Zone: Tools & Focus Mode */}
      <div className="cmd-zone">
        <button
          className={`mode-btn ${isHorizon ? "active-compare" : ""}`}
          onClick={onToggleHorizon}
          title="Side-on view (H)"
        >
          <Eye size={13} />
          <span className="cmd-hide-sm">Horizon</span>
        </button>

        <div className="cmd-pill-group">
          <button
            className={`mode-btn ${showGlobalPlanes ? "active-compare" : ""}`}
            onClick={onToggleGlobalPlanes}
            title="Live worldwide traffic from OpenSky"
          >
            <Globe size={13} />
            <span className="mono">
              {globalShownCount > 0 ? `${(globalShownCount / 1000).toFixed(1)}k` : "World"}
            </span>
          </button>
          <button
            className={`mode-btn ${isGlobeMode ? "active-compare" : ""}`}
            onClick={onZoomWorld}
            title="Switch between globe and regional view (G)"
          >
            Globe
          </button>
          <button
            className={`mode-btn ${showSpaceLayer ? "active-daos" : ""}`}
            onClick={onToggleSpaceLayer}
            title="Satellites and tracked debris (S)"
          >
            <Satellite size={13} />
            <span className="cmd-hide-sm">Space</span>
          </button>
        </div>

        <button
          className={`mode-btn ${dropPinMode ? "active-static" : ""}`}
          onClick={onToggleDropPin}
          title="Place a breakup anywhere on the map"
        >
          <Crosshair size={13} />
          <span className="cmd-hide-sm">{dropPinMode ? "Click map" : "Pin"}</span>
        </button>

        <button
          className={`mode-btn ${showVerticalRadar ? "active-compare" : ""}`}
          onClick={onToggleVerticalRadar}
          title="Altitude vs downrange cross-section"
        >
          <Activity size={13} />
          <span className="cmd-hide-sm">Profile</span>
        </button>

        <button
          className={`mode-btn ${demoActive ? "active-daos" : ""}`}
          onClick={onToggleDemo}
          title="Three-step guided tour"
        >
          <BookOpen size={13} />
          <span className="cmd-hide-sm">{demoActive ? "Exit tour" : "Tour"}</span>
        </button>

        <button
          className={`mode-btn ${focusMode ? "active-compare" : ""}`}
          onClick={onToggleFocus}
          title="Hide panels (F)"
        >
          {focusMode ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          <span className="cmd-hide-sm">{focusMode ? "Panels" : "Focus"}</span>
        </button>

        <button
          className="mode-btn"
          onClick={onOpenHotkeys}
          title="Keyboard shortcuts (?)"
        >
          <HelpCircle size={13} />
        </button>
      </div>
    </header>
  );
};
