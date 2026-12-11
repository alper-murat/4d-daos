import React, { useState } from "react";
import {
  Activity,
  Cpu,
  Crosshair,
  Globe,
  Layers,
  PanelLeftClose,
  Plane,
  RefreshCw,
  ShieldCheck,
  Wind,
} from "lucide-react";
import type {
  EngineMode,
  SensorLocks,
  SimulationRequest,
  SimulationResponse,
} from "../types";

type ControlTab = "mission" | "whatif" | "altitudes";

interface ControlPanelProps {
  request: SimulationRequest;
  sim: SimulationResponse | null;
  loading: boolean;
  onUpdateRequest: (patch: Partial<SimulationRequest>) => void;
  currentTimeMin: number;
  onCollapse: () => void;
  globalStats: { total: number; shown: number; source: string };
  onRefreshGlobal: () => void;
  spaceStats: { count: number; source: string };
  onRefreshSpace: () => void;
  onOpenValidation: () => void;
  authorityGateMode: boolean;
  onToggleAuthorityGate: () => void;
  bandHoldExtraMin: Record<string, number>;
  approvedBands: Record<string, boolean>;
  onApproveBand: (bandId: string) => void;
  onHoldBand: (bandId: string) => void;
  sensors: SensorLocks;
  onToggleSensor: (key: keyof SensorLocks) => void;
  dropPinMode: boolean;
  onToggleDropPin: () => void;
}

export const ControlPanel: React.FC<ControlPanelProps> = ({
  request,
  sim,
  loading,
  onUpdateRequest,
  currentTimeMin,
  onCollapse,
  globalStats,
  onRefreshGlobal,
  spaceStats,
  onRefreshSpace,
  onOpenValidation,
  authorityGateMode,
  onToggleAuthorityGate,
  bandHoldExtraMin,
  approvedBands,
  onApproveBand,
  onHoldBand,
  sensors,
  onToggleSensor,
  dropPinMode,
  onToggleDropPin,
}) => {
  const [tab, setTab] = useState<ControlTab>("mission");
  const activeSensorCount =
    (sensors.operator_telemetry ? 1 : 0) +
    (sensors.primary_radar ? 1 : 0) +
    (sensors.space_ir ? 1 : 0);
  const metrics = sim?.engine_metrics;
  const snappedMin = Math.max(0, Math.min(60, Math.floor(currentTimeMin / 2) * 2));
  const activeSlicesNow = new Set(
    (sim?.hazard_slices ?? [])
      .filter((s) => s.time_min === snappedMin)
      .map((s) => s.band_id)
  );

  const setEngine = (engine: EngineMode) => onUpdateRequest({ engine });

  return (
    <aside className="left-rail glass-panel">
      {/* Compact Header & Tabs */}
      <div className="rail-header-wrap">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ fontWeight: 600, fontSize: 11, letterSpacing: "0.06em", color: "var(--text-secondary)" }}>
              MISSION CONTROL
            </span>
            {sim && (
              <span className="badge badge-cyan mono">
                {sim.engine_metrics.compute_time_ms} ms
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {loading && <RefreshCw size={12} color="#a1a1aa" className="spin" />}
            <button className="rail-collapse-btn" onClick={onCollapse} title="Hide Left Panel">
              <PanelLeftClose size={12} />
            </button>
          </div>
        </div>

        <div className="rail-tabs">
          <button
            className={`rail-tab ${tab === "mission" ? "active" : ""}`}
            onClick={() => setTab("mission")}
          >
            Mission
          </button>
          <button
            className={`rail-tab ${tab === "whatif" ? "active" : ""}`}
            onClick={() => setTab("whatif")}
          >
            What-If
          </button>
          <button
            className={`rail-tab ${tab === "altitudes" ? "active" : ""}`}
            onClick={() => setTab("altitudes")}
          >
            Altitudes
          </button>
        </div>
      </div>

      {/* TAB 1: MISSION, ENGINE & LIVE FEEDS */}
      {tab === "mission" && (
        <>
          <div className="section-card">
            <div className="section-title">
              <span>Dispersion Engine</span>
              <Cpu size={12} color="#71717a" />
            </div>
            <div className="seg-group">
              <button
                className={`seg-btn ${request.engine === "surrogate" ? "active" : ""}`}
                onClick={() => setEngine("surrogate")}
              >
                ML Surrogate
                <span className="seg-sub">Real-Time Conformal</span>
              </button>
              <button
                className={`seg-btn ${request.engine === "monte_carlo" ? "active" : ""}`}
                onClick={() => setEngine("monte_carlo")}
              >
                3-DOF Physics
                <span className="seg-sub">{request.num_fragments} Frags</span>
              </button>
            </div>
            {sim && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: 6,
                  paddingTop: 6,
                  borderTop: "1px solid var(--border-subtle)",
                  fontSize: 10.5,
                }}
              >
                <div>
                  <div style={{ color: "var(--text-muted)", fontSize: 9.5 }}>SPEEDUP</div>
                  <div className="mono" style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                    {sim.engine_metrics.speedup_factor}× vs MC
                  </div>
                </div>
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", color: "var(--text-muted)", fontSize: 9.5 }}>
                    <span>CONFORMAL</span>
                    <button
                      onClick={onOpenValidation}
                      style={{
                        border: "1px solid var(--border-subtle)",
                        background: "var(--bg-card)",
                        color: "var(--text-secondary)",
                        fontSize: 9,
                        padding: "1px 5px",
                        borderRadius: 3,
                        cursor: "pointer",
                      }}
                      title="Open Conformal AI Calibration & Safety Proof"
                    >
                      AI Proof
                    </button>
                  </div>
                  <div className="mono" style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                    {sim.engine_metrics.conformal_coverage_pct !== null
                      ? `${sim.engine_metrics.conformal_coverage_pct}% held-out`
                      : "Reference MC"}{" "}
                    (±{sim.engine_metrics.conformal_margin_km}km)
                  </div>
                </div>
                {sim.engine_metrics.engine_note && (
                  <div style={{ gridColumn: "1 / -1", fontSize: 9.5, color: "#fde047" }}>
                    {sim.engine_metrics.engine_note}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="section-card">
            <div className="section-title">
              <span>Global & Live Feeds</span>
              <Globe size={12} color="#71717a" />
            </div>

            <button
              className={`btn-action ${dropPinMode ? "primary" : ""}`}
              onClick={onToggleDropPin}
            >
              <Crosshair size={13} />
              <span>
                {dropPinMode
                  ? "Click Map to Drop Pin (Esc)"
                  : request.scenario_id === "custom_global"
                  ? "Relocate Global Breakup Pin"
                  : "Drop Breakup Pin Anywhere"}
              </span>
            </button>

            {request.scenario_id === "custom_global" &&
              request.custom_breakup_lat !== undefined &&
              request.custom_breakup_lon !== undefined && (
                <div
                  style={{
                    background: "var(--bg-card)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: 5,
                    padding: "6px 8px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5 }}>
                    <span style={{ color: "var(--text-secondary)", fontWeight: 600 }}>CUSTOM PIN</span>
                    <span className="mono" style={{ color: "var(--text-primary)" }}>
                      {request.custom_breakup_lat.toFixed(2)}°, {request.custom_breakup_lon.toFixed(2)}°
                    </span>
                  </div>
                  <div className="slider-row">
                    <div className="slider-label">
                      <span>Trajectory Heading</span>
                      <span className="mono">{(request.custom_heading_deg ?? 85).toFixed(0)}°</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={355}
                      step={5}
                      value={request.custom_heading_deg ?? 85}
                      onChange={(e) =>
                        onUpdateRequest({ custom_heading_deg: parseFloat(e.target.value) })
                      }
                    />
                  </div>
                </div>
              )}

            <button
              className="btn-action"
              onClick={() => onUpdateRequest({ use_live_wind: !request.use_live_wind })}
            >
              {request.use_live_wind ? (
                <span className="status-dot" style={{ background: "#22c55e" }} />
              ) : (
                <Wind size={13} />
              )}
              <span>
                {request.use_live_wind ? "Live Open-Meteo Wind: ON" : "Fetch Live Wind (Open-Meteo)"}
              </span>
            </button>

            <button
              className="btn-action"
              onClick={() => onUpdateRequest({ use_live_flights: !request.use_live_flights })}
            >
              {request.use_live_flights ? (
                <span className="status-dot" style={{ background: "#22c55e" }} />
              ) : (
                <Plane size={13} />
              )}
              <span>
                {request.use_live_flights ? "Live OpenSky ADS-B: ON" : "Fetch Live Flights (OpenSky)"}
              </span>
            </button>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                paddingTop: 6,
                borderTop: "1px solid var(--border-subtle)",
                fontSize: 10,
                color: "var(--text-muted)",
              }}
            >
              <span className="mono">
                World: {globalStats.shown.toLocaleString()} / {globalStats.total.toLocaleString()}
              </span>
              <button
                className="rail-collapse-btn"
                style={{ width: 20, height: 20 }}
                onClick={onRefreshGlobal}
                title="Refresh OpenSky World Snapshot"
              >
                <RefreshCw size={10} />
              </button>
            </div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                fontSize: 10,
                color: "var(--text-muted)",
              }}
            >
              <span className="mono">
                Space: {spaceStats.count} · {spaceStats.source}
              </span>
              <button
                className="rail-collapse-btn"
                style={{ width: 20, height: 20 }}
                onClick={onRefreshSpace}
                title="Refresh Live CelesTrak GP Orbits"
              >
                <RefreshCw size={10} />
              </button>
            </div>
            <div
              style={{
                paddingTop: 6,
                borderTop: "1px solid var(--border-subtle)",
                display: "flex",
                flexDirection: "column",
                gap: 5,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 9.5, color: "var(--text-muted)" }}>
                <span style={{ fontWeight: 600, letterSpacing: "0.06em" }}>SENSOR FUSION</span>
                <span
                  className="mono"
                  style={{
                    color:
                      activeSensorCount === 3
                        ? "#86efac"
                        : activeSensorCount >= 1
                        ? "#fde047"
                        : "#fca5a5",
                  }}
                >
                  {activeSensorCount === 3
                    ? "3/3 LOCKED"
                    : activeSensorCount >= 1
                    ? "DEGRADED"
                    : "FAIL-SAFE"}
                </span>
              </div>
              <div className="seg-3">
                {(
                  [
                    ["operator_telemetry", "Op. Telem"],
                    ["primary_radar", "ATC Radar"],
                    ["space_ir", "Space IR"],
                  ] as const
                ).map(([key, label]) => {
                  const on = sensors[key];
                  return (
                    <button
                      key={key}
                      className={`flight-tab ${on ? "active" : ""}`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 4,
                        padding: "5px 4px",
                        fontSize: 9.5,
                      }}
                      onClick={() => onToggleSensor(key)}
                      title="Toggle this sensor's track. The backend fuses the locked sensors' position errors (inverse-variance) and scales the dispersion uncertainty both engines run with."
                    >
                      <span
                        className="status-dot"
                        style={{ background: on ? "#22c55e" : "#ef4444" }}
                      />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
              {metrics && metrics.sensor_sigma_km !== null && (
                <div
                  className="mono"
                  style={{ fontSize: 9.5, color: "var(--text-muted)", display: "flex", justifyContent: "space-between" }}
                  title="Fused 1σ breakup-position error and the uncertainty scale the dispersion ran with"
                >
                  <span>fused σ {metrics.sensor_sigma_km.toFixed(2)} km</span>
                  <span style={{ color: metrics.uncertainty_capped ? "#fca5a5" : undefined }}>
                    run at {metrics.effective_uncertainty_scale.toFixed(2)}×
                    {metrics.uncertainty_capped ? " (max)" : ""}
                  </span>
                </div>
              )}
            </div>
            {sim && (
              <div style={{ fontSize: 10, color: "var(--text-muted)" }}>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>Wind:</span>
                  <span className="mono">{sim.engine_metrics.wind_source}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>Traffic:</span>
                  <span className="mono">{sim.engine_metrics.flight_source}</span>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* TAB 2: ATMOSPHERIC, BREAKUP & SAFETY WHAT-IF */}
      {tab === "whatif" && (
        <div className="section-card">
          <div className="section-title">
            <span>Atmospheric & Safety Parameters</span>
            <Activity size={12} color="#71717a" />
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span>Jet Stream Wind Speed</span>
              <span className="mono">{request.wind_speed_multiplier.toFixed(2)}×</span>
            </div>
            <input
              type="range"
              min={0.4}
              max={2.2}
              step={0.05}
              value={request.wind_speed_multiplier}
              onChange={(e) =>
                onUpdateRequest({ wind_speed_multiplier: parseFloat(e.target.value) })
              }
            />
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span>Wind Vector Shift</span>
              <span className="mono">
                {request.wind_dir_offset_deg >= 0 ? "+" : ""}
                {request.wind_dir_offset_deg.toFixed(0)}°
              </span>
            </div>
            <input
              type="range"
              min={-60}
              max={60}
              step={5}
              value={request.wind_dir_offset_deg}
              onChange={(e) =>
                onUpdateRequest({ wind_dir_offset_deg: parseFloat(e.target.value) })
              }
            />
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span>Breakup Altitude</span>
              <span className="mono">{request.breakup_alt_km.toFixed(0)} km</span>
            </div>
            <input
              type="range"
              min={45}
              max={90}
              step={1}
              value={request.breakup_alt_km}
              onChange={(e) =>
                onUpdateRequest({ breakup_alt_km: parseFloat(e.target.value) })
              }
            />
          </div>

          <div className="slider-row">
            <div className="slider-label">
              <span>Dispersion Uncertainty</span>
              <span className="mono">
                {request.uncertainty_scale.toFixed(2)}×
                {metrics && Math.abs(metrics.effective_uncertainty_scale - request.uncertainty_scale) > 0.005
                  ? ` → ${metrics.effective_uncertainty_scale.toFixed(2)}× w/ sensors`
                  : ""}
              </span>
            </div>
            <input
              type="range"
              min={0.8}
              max={2.5}
              step={0.05}
              value={request.uncertainty_scale}
              onChange={(e) =>
                onUpdateRequest({ uncertainty_scale: parseFloat(e.target.value) })
              }
            />
          </div>

          <div className="slider-row" style={{ paddingTop: 4 }}>
            <div className="slider-label">
              <span>Safety Threshold (Max Pc)</span>
              <span className="mono" style={{ color: "var(--text-primary)" }}>
                {request.risk_threshold_pc.toExponential(0)}
              </span>
            </div>
            <div className="seg-3">
              {[
                { val: 1e-6, label: "10⁻⁶", sub: "Relaxed" },
                { val: 1e-7, label: "10⁻⁷", sub: "FAA Std" },
                { val: 1e-8, label: "10⁻⁸", sub: "Ultra-Safe" },
              ].map((opt) => (
                <button
                  key={opt.val}
                  className={`seg-btn ${
                    Math.abs(request.risk_threshold_pc - opt.val) < opt.val * 0.2 ? "active" : ""
                  }`}
                  style={{ padding: "5px 4px", textAlign: "center" }}
                  onClick={() => onUpdateRequest({ risk_threshold_pc: opt.val })}
                >
                  <span className="mono">{opt.label}</span>
                  <span className="seg-sub">{opt.sub}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: TOP-DOWN ALTITUDE CASCADE & ANSP AUTHORITY GATE */}
      {tab === "altitudes" && (
        <div className="section-card">
          <div className="section-title">
            <span>Top-Down Altitude Cascade</span>
            <Layers size={12} color="#71717a" />
          </div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "6px 8px",
              background: "var(--bg-card)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 5,
            }}
          >
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-primary)" }}>
                ANSP Authority Gate
              </div>
              <div style={{ fontSize: 9.5, color: "var(--text-muted)" }}>
                Require human approval before reopening (Key: A)
              </div>
            </div>
            <button
              className={`speed-pill ${authorityGateMode ? "active" : ""}`}
              onClick={onToggleAuthorityGate}
            >
              {authorityGateMode ? "ON" : "AUTO"}
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {(sim?.band_reopen_schedule ?? []).map((band) => {
              const extraHold = bandHoldExtraMin[band.band_id] ?? 0;
              const effectiveReopen = Math.min(60, band.reopen_min + extraHold);
              const rawActive = activeSlicesNow.has(band.band_id);
              const awaitingApproval =
                authorityGateMode &&
                band.first_active_min !== null &&
                currentTimeMin >= effectiveReopen &&
                !approvedBands[band.band_id];
              const isHeld =
                rawActive ||
                (extraHold > 0 && currentTimeMin < effectiveReopen) ||
                awaitingApproval;
              return (
                <div
                  key={band.band_id}
                  className={`band-row ${isHeld ? "restricted" : "open"}`}
                  style={{ flexDirection: "column", alignItems: "stretch", gap: 5 }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 11 }}>{band.band_label}</div>
                      <div style={{ fontSize: 9.5, color: "var(--text-muted)" }}>
                        {band.first_active_min === null
                          ? "Clear entire 60m window"
                          : `Pc < target T+${effectiveReopen}m${extraHold > 0 ? ` (+${extraHold}m hold)` : ""}`}
                      </div>
                    </div>
                    <span
                      className={`badge ${
                        awaitingApproval ? "badge-amber" : isHeld ? "badge-red" : "badge-green"
                      }`}
                    >
                      {awaitingApproval ? "READY" : isHeld ? "HOLD" : "OPEN"}
                    </span>
                  </div>
                  {band.first_active_min !== null && isHeld && (
                    <div style={{ display: "flex", gap: 4 }}>
                      {awaitingApproval && (
                        <button
                          className="flight-tab active"
                          style={{ color: "#86efac", borderColor: "rgba(34,197,94,0.35)" }}
                          onClick={() => onApproveBand(band.band_id)}
                        >
                          Approve Release
                        </button>
                      )}
                      <button
                        className="flight-tab"
                        onClick={() => onHoldBand(band.band_id)}
                      >
                        Hold +10m
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              fontSize: 10.5,
              color: "var(--text-muted)",
              paddingTop: 6,
              borderTop: "1px solid var(--border-subtle)",
            }}
          >
            <ShieldCheck size={12} color="#22c55e" />
            <span>Human-in-the-loop ANSP release authority</span>
          </div>
        </div>
      )}
    </aside>
  );
};
