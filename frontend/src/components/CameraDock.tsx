import React, { useState } from "react";
import {
  Box,
  Compass,
  Eye,
  Map,
  Mountain,
  Move3d,
  Orbit,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { MapTheme } from "./MapViewport";

interface CameraDockProps {
  pitch: number;
  bearing: number;
  verticalScale: number;
  orbitDragMode: boolean;
  autoOrbit: boolean;
  rightOffsetPx: number;
  horizonBearing: number;
  defaultBearing: number;
  mapTheme: MapTheme;
  terrainExaggeration: number;
  onSetCamera: (pitch?: number, bearing?: number, duration?: number) => void;
  onChangeVerticalScale: (scale: number) => void;
  onToggleOrbitDrag: (val: boolean) => void;
  onToggleAutoOrbit: () => void;
  onChangeMapTheme: (theme: MapTheme) => void;
  onChangeTerrainExaggeration: (val: number) => void;
}

function normalizeBearing180(b: number): number {
  let res = ((b + 180) % 360 + 360) % 360 - 180;
  if (res === -180) res = 180;
  return Math.round(res);
}

export const CameraDock: React.FC<CameraDockProps> = ({
  pitch,
  bearing,
  verticalScale,
  orbitDragMode,
  autoOrbit,
  rightOffsetPx,
  horizonBearing,
  defaultBearing,
  mapTheme,
  terrainExaggeration,
  onSetCamera,
  onChangeVerticalScale,
  onToggleOrbitDrag,
  onToggleAutoOrbit,
  onChangeMapTheme,
  onChangeTerrainExaggeration,
}) => {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const displayBearing = normalizeBearing180(bearing);

  return (
    <div className="camera-strip glass-panel" style={{ right: rightOffsetPx }}>
      <button
        className={`cam-icon-btn ${pitch <= 15 ? "active" : ""}`}
        onClick={() => onSetCamera(0, 0, 650)}
        title="Top-Down 0° View"
      >
        <Map size={14} />
      </button>

      <button
        className={`cam-icon-btn ${pitch > 15 && pitch < 65 ? "active" : ""}`}
        onClick={() => onSetCamera(50, defaultBearing, 650)}
        title="3D Perspective 50°"
      >
        <Box size={14} />
      </button>

      <button
        className={`cam-icon-btn ${pitch >= 65 ? "active" : ""}`}
        onClick={() => {
          onSetCamera(78, horizonBearing, 750);
          if (verticalScale < 6.5) onChangeVerticalScale(7.0);
        }}
        title="Horizon 78° Broadside 4D View (Key: H)"
      >
        <Eye size={14} />
      </button>

      <button
        className={`cam-icon-btn ${orbitDragMode ? "active" : ""}`}
        onClick={() => onToggleOrbitDrag(!orbitDragMode)}
        title={orbitDragMode ? "Orbit Drag ON (Left-drag tilts & orbits)" : "Enable Left-Drag Orbit"}
      >
        <Move3d size={14} />
      </button>

      <button
        className={`cam-icon-btn ${autoOrbit ? "active" : ""}`}
        onClick={onToggleAutoOrbit}
        title="Toggle 360° Auto-Orbit Spin"
      >
        <Orbit size={14} />
      </button>

      <button
        className={`cam-icon-btn ${popoverOpen ? "active" : ""}`}
        onClick={() => setPopoverOpen((o) => !o)}
        title="Camera Sliders, Map Style & 3D Mountains"
      >
        <SlidersHorizontal size={14} />
      </button>

      {/* Expandable Popover (closed by default to maximize 3D map canvas) */}
      {popoverOpen && (
        <div className="camera-popover glass-panel">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 10, fontWeight: 600, color: "#a1a1aa", letterSpacing: "0.07em" }}>
              CAMERA & TERRAIN
            </span>
            <button
              className="rail-collapse-btn"
              style={{ width: 20, height: 20 }}
              onClick={() => setPopoverOpen(false)}
            >
              <X size={11} />
            </button>
          </div>

          <div className="seg-3">
            {(
              [
                ["satellite", "Satellite"],
                ["topo", "Topo 3D"],
                ["dark", "Dark"],
              ] as [MapTheme, string][]
            ).map(([id, label]) => (
              <button
                key={id}
                className={`seg-btn ${mapTheme === id ? "active" : ""}`}
                style={{ padding: "5px 4px", textAlign: "center", fontSize: 10 }}
                onClick={() => onChangeMapTheme(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span>Tilt (Horizon)</span>
              <span className="mono">{pitch}°</span>
            </div>
            <input
              type="range"
              min={0}
              max={85}
              step={1}
              value={pitch}
              onChange={(e) => onSetCamera(parseFloat(e.target.value), undefined, 0)}
            />
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Compass size={11} /> Orbit Heading
              </span>
              <span className="mono">{displayBearing}°</span>
            </div>
            <input
              type="range"
              min={-180}
              max={180}
              step={2}
              value={displayBearing}
              onChange={(e) => onSetCamera(undefined, parseFloat(e.target.value), 0)}
            />
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span>4D Altitude Scale</span>
              <span className="mono">{verticalScale.toFixed(1)}×</span>
            </div>
            <input
              type="range"
              min={2}
              max={12}
              step={0.5}
              value={verticalScale}
              onChange={(e) => onChangeVerticalScale(parseFloat(e.target.value))}
            />
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <Mountain size={11} /> 3D Mountains
              </span>
              <span className="mono">{terrainExaggeration.toFixed(1)}×</span>
            </div>
            <input
              type="range"
              min={0}
              max={16}
              step={0.5}
              value={terrainExaggeration}
              onChange={(e) => onChangeTerrainExaggeration(parseFloat(e.target.value))}
            />
          </div>
        </div>
      )}
    </div>
  );
};
