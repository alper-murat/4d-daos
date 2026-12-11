import React, { useMemo, useState } from "react";
import { FileText, PanelRightClose, Plane, ShieldAlert, Video, X } from "lucide-react";
import type { BandReopenInfo, FlightPathResult, SimulationResponse } from "../types";

interface AnalyticsPanelProps {
  sim: SimulationResponse | null;
  currentTimeMin: number;
  selectedCallsign: string | null;
  onSelectCallsign: (callsign: string | null) => void;
  followFlight: boolean;
  onToggleFollowFlight: () => void;
  onOpenValidation: () => void;
  adjustedSavings?: { pct: number; usd: number; delayMin: number };
  onOpenNotam: () => void;
  onCollapse: () => void;
}

type FlightFilter = "all" | "saved" | "rerouted" | "blocked";

const ReopenGanttChart: React.FC<{
  schedule: BandReopenInfo[];
  currentTimeMin: number;
}> = ({ schedule, currentTimeMin }) => {
  const width = 290;
  const rowH = 20;
  const leftPad = 76;
  const chartW = width - leftPad - 8;
  const height = schedule.length * rowH + 18;
  const playX = leftPad + (Math.min(60, Math.max(0, currentTimeMin)) / 60) * chartW;

  return (
    <svg width="100%" viewBox={`0 0 ${width} ${height}`} style={{ display: "block" }}>
      {[0, 20, 40, 60].map((tick) => {
        const x = leftPad + (tick / 60) * chartW;
        return (
          <g key={tick}>
            <line
              x1={x}
              y1={2}
              x2={x}
              y2={schedule.length * rowH + 2}
              stroke="rgba(255,255,255,0.08)"
              strokeDasharray="2 2"
            />
            <text
              x={x}
              y={height - 2}
              textAnchor="middle"
              fill="#71717a"
              fontSize="8.5"
              fontFamily="var(--font-mono)"
            >
              T+{tick}
            </text>
          </g>
        );
      })}

      {schedule.map((band, idx) => {
        const y = idx * rowH + 4;
        const startMin = band.first_active_min ?? 0;
        const endMin = band.first_active_min === null ? 0 : band.reopen_min;
        const x1 = leftPad + (startMin / 60) * chartW;
        const barW = Math.max(0, ((endMin - startMin) / 60) * chartW);
        const colors = ["#dc2626", "#ea580c", "#d97706", "#ca8a04"];
        return (
          <g key={band.band_id}>
            <text
              x={0}
              y={y + 10}
              fill="#a1a1aa"
              fontSize="9"
              fontFamily="var(--font-mono)"
            >
              {band.band_label}
            </text>
            <rect
              x={leftPad}
              y={y + 1}
              width={chartW}
              height={11}
              rx={2}
              fill="rgba(255, 255, 255, 0.06)"
            />
            {barW > 0 && (
              <rect
                x={x1}
                y={y + 1}
                width={barW}
                height={11}
                rx={2}
                fill={colors[idx] ?? "#d97706"}
                fillOpacity={0.85}
              />
            )}
          </g>
        );
      })}

      <line
        x1={playX}
        y1={0}
        x2={playX}
        y2={schedule.length * rowH + 4}
        stroke="#f4f4f5"
        strokeWidth={1.5}
      />
    </svg>
  );
};

export const AnalyticsPanel: React.FC<AnalyticsPanelProps> = ({
  sim,
  currentTimeMin,
  selectedCallsign,
  onSelectCallsign,
  followFlight,
  onToggleFollowFlight,
  onOpenValidation,
  adjustedSavings,
  onOpenNotam,
  onCollapse,
}) => {
  const [filter, setFilter] = useState<FlightFilter>("all");

  const filteredFlights = useMemo<FlightPathResult[]>(() => {
    if (!sim) return [];
    const list = sim.flights.filter((f) => {
      if (filter === "saved") return f.static_status === "BLOCKED" && f.daos_status === "CLEAR";
      if (filter === "rerouted") return f.daos_status === "REROUTED";
      if (filter === "blocked") return f.static_status === "BLOCKED";
      return true;
    });
    return list.sort((a, b) => b.cost_saved_usd - a.cost_saved_usd);
  }, [sim, filter]);

  const selectedFlight = useMemo(
    () => sim?.flights.find((f) => f.callsign === selectedCallsign) ?? null,
    [sim, selectedCallsign]
  );

  const econ = sim?.economics;
  const riskCapExp = sim ? Math.round(-Math.log10(sim.engine_metrics.risk_threshold_pc)) : 7;

  return (
    <aside className="right-rail glass-panel">
      <div className="rail-header-wrap">
        <div className="section-title">
          <span>Impact &amp; Dispatch</span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              className={`badge ${!econ || econ.risk_compliant ? "badge-green" : "badge-red"}`}
              style={{ cursor: "pointer" }}
              onClick={onOpenValidation}
              title="Computed aircraft Pc vs target · open validation details"
            >
              {!econ || econ.risk_compliant
                ? <>Pc &lt; 10⁻{riskCapExp} MET</>
                : <>{econ.risk_violations} ABOVE 10⁻{riskCapExp}</>}
            </button>
            <button className="rail-collapse-btn" onClick={onCollapse} title="Hide Right Panel">
              <PanelRightClose size={12} />
            </button>
          </div>
        </div>
      </div>

      {/* Flat Hero Impact Section */}
      <div className="hero-impact-card">
        <div className="hero-stat-row">
          <div>
            <div style={{ fontSize: 9.5, fontWeight: 600, color: "var(--text-muted)", letterSpacing: "0.06em" }}>
              4D AIRSPACE SAVED
            </div>
            <div className="hero-pct mono">
              {econ ? `${adjustedSavings ? adjustedSavings.pct : econ.volume_hours_saved_pct}%` : "--"}
            </div>
          </div>
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: 9.5, color: "var(--text-muted)", letterSpacing: "0.06em" }}>NET SAVINGS</div>
            <div className="mono" style={{ fontSize: 16, fontWeight: 600, color: "var(--text-primary)" }}>
              {econ ? `$${(adjustedSavings ? adjustedSavings.usd : econ.total_economic_savings_usd).toLocaleString()}` : "--"}
            </div>
          </div>
        </div>

        {/* Visual Static vs 4D-DAOS Bar */}
        <div className="hero-compare-bar" title="Green = Airspace kept operational vs Static closure">
          <div
            className="hero-compare-fill"
            style={{
              width: `${
                econ ? Math.min(100, adjustedSavings ? adjustedSavings.pct : econ.volume_hours_saved_pct) : 0
              }%`,
            }}
          />
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 10.5,
            color: "var(--text-secondary)",
          }}
        >
          <span>
            <strong className="mono" style={{ color: "var(--text-primary)", fontWeight: 600 }}>
              {econ ? `${econ.flights_kept_operational}/${econ.static_blocked_flights}` : "--"}
            </strong>{" "}
            flights kept moving
          </span>
          <span className="mono" style={{ color: "var(--text-muted)" }}>
            {econ ? `${econ.daos_rerouted_flights} rerouted` : ""}
          </span>
        </div>
      </div>

      {/* Hairline-Grid 2x2 Telemetry Strip */}
      <div className="telemetry-mini-grid">
        <div className="telemetry-cell">
          <div className="telemetry-cell-label">Delay Saved</div>
          <div className="telemetry-cell-val mono">
            {econ ? `${Math.round(adjustedSavings ? adjustedSavings.delayMin : econ.delay_minutes_saved).toLocaleString()} min` : "--"}
          </div>
        </div>
        <div className="telemetry-cell">
          <div className="telemetry-cell-label">CO₂ Avoided</div>
          <div className="telemetry-cell-val mono">
            {econ ? `${(econ.co2_saved_kg / 1000).toFixed(1)} t` : "--"}
          </div>
        </div>
        <div className="telemetry-cell">
          <div className="telemetry-cell-label">Max Risk Pc</div>
          <div className="telemetry-cell-val mono">
            {econ ? econ.max_aircraft_risk_pc.toExponential(1) : "--"}
          </div>
        </div>
        <div className="telemetry-cell">
          <div className="telemetry-cell-label">Compute</div>
          <div className="telemetry-cell-val mono">
            {sim ? `${sim.engine_metrics.compute_time_ms} ms` : "--"}
          </div>
        </div>
      </div>

      {/* Selected Flight Dispatch Comparison Card */}
      {selectedFlight && (
        <div className="dispatch-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span className="mono" style={{ fontWeight: 600, color: "var(--text-primary)", fontSize: 11.5 }}>
              {selectedFlight.callsign} · {selectedFlight.origin}→{selectedFlight.destination}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                className={`speed-pill ${followFlight ? "active" : ""}`}
                style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                onClick={onToggleFollowFlight}
                title="Track behind jet in 3D Chase Camera (Key: C)"
              >
                <Video size={10} />
                <span>{followFlight ? "Following" : "Follow Jet"}</span>
              </button>
              <button
                className="rail-collapse-btn"
                onClick={() => onSelectCallsign(null)}
                title="Clear Selection"
                style={{ width: 20, height: 20 }}
              >
                <X size={11} />
              </button>
            </div>
          </div>
          <div style={{ fontSize: 10.5, color: "var(--text-secondary)" }}>
            {selectedFlight.airline} · {selectedFlight.aircraft_type} · FL{selectedFlight.cruise_fl}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, fontSize: 10 }}>
            <div style={{ background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.2)", padding: "4px 6px", borderRadius: 4 }}>
              <div style={{ color: "#fca5a5", fontWeight: 600 }}>STATIC</div>
              <div className="mono">{selectedFlight.static_status}</div>
            </div>
            <div style={{ background: "rgba(34,197,94,0.08)", border: "1px solid rgba(34,197,94,0.2)", padding: "4px 6px", borderRadius: 4 }}>
              <div style={{ color: "#86efac", fontWeight: 600 }}>4D-DAOS</div>
              <div className="mono">{selectedFlight.reroute_type}</div>
            </div>
          </div>
          <div style={{ fontSize: 10.5, color: "var(--text-secondary)" }}>{selectedFlight.reroute_note}</div>
          <div
            className="mono"
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: 10,
              paddingTop: 5,
              borderTop: "1px solid var(--border-subtle)",
            }}
          >
            <span style={{ color: "var(--text-muted)" }}>
              Pc {selectedFlight.unmitigated_risk_pc.toExponential(1)} →{" "}
              <strong
                style={{
                  color:
                    sim && selectedFlight.max_risk_pc >= sim.engine_metrics.risk_threshold_pc
                      ? "#f87171"
                      : "var(--text-primary)",
                }}
              >
                {selectedFlight.max_risk_pc.toExponential(1)}
              </strong>
            </span>
            <span style={{ color: "var(--text-primary)", fontWeight: 600 }}>
              +{selectedFlight.delay_saved_min}m · ${selectedFlight.cost_saved_usd.toLocaleString()}
            </span>
          </div>
        </div>
      )}

      {/* Top-Down Reopening Timeline Gantt */}
      <div className="section-card">
        <div className="section-title">
          <span>Band Closure Timeline (T+0 → T+60m)</span>
        </div>
        {sim && (
          <ReopenGanttChart
            schedule={sim.band_reopen_schedule}
            currentTimeMin={currentTimeMin}
          />
        )}
      </div>

      {/* Flight Impact Inspector */}
      <div className="section-card" style={{ flex: 1, minHeight: 180 }}>
        <div className="section-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <Plane size={11} color="#71717a" />
            Flight Inspector ({filteredFlights.length})
          </span>
          <ShieldAlert size={11} color="#71717a" />
        </div>

        <div className="flight-tabs">
          {(
            [
              ["all", "All"],
              ["blocked", "Blocked"],
              ["saved", "4D-Clear"],
              ["rerouted", "Rerouted"],
            ] as [FlightFilter, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              className={`flight-tab ${filter === id ? "active" : ""}`}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flight-list">
          {filteredFlights.map((f) => {
            const isSel = selectedCallsign === f.callsign;
            const badgeClass =
              f.daos_status === "CLEAR"
                ? "badge-green"
                : f.daos_status === "REROUTED"
                ? "badge-amber"
                : "badge-red";
            return (
              <div
                key={f.callsign}
                className={`flight-item ${isSel ? "selected" : ""}`}
                onClick={() => onSelectCallsign(isSel ? null : f.callsign)}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 2,
                  }}
                >
                  <span className="mono" style={{ fontWeight: 700, fontSize: 11 }}>
                    {f.callsign}{" "}
                    <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                      {f.origin}→{f.destination} · FL{f.cruise_fl}
                    </span>
                  </span>
                  <span className={`badge ${badgeClass}`}>{f.daos_status}</span>
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 10,
                    color: "var(--text-secondary)",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 195 }}>
                    {f.reroute_note}
                  </span>
                  <span className="mono" style={{ color: f.cost_saved_usd > 0 ? "#d4d4d8" : "#71717a" }}>
                    {f.cost_saved_usd > 0 ? `+$${f.cost_saved_usd.toLocaleString()}` : "$0"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Digital NOTAM Export Trigger */}
      <div style={{ padding: "10px 12px" }}>
        <button className="btn-action primary" onClick={onOpenNotam}>
          <FileText size={13} />
          <span>Export Digital NOTAM / GeoJSON</span>
        </button>
      </div>
    </aside>
  );
};
