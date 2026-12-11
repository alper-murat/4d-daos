import React, { useMemo, useState } from "react";
import { ChevronRight, FileText, PanelRightClose, Video, X } from "lucide-react";
import type { BandReopenInfo, FlightPathResult, PlanSafety, SafetyCheck, SimulationResponse } from "../types";

export interface SafetyState {
  check: SafetyCheck | null;
  loading: boolean;
  error: string | null;
}

interface AnalyticsPanelProps {
  sim: SimulationResponse | null;
  currentTimeMin: number;
  selectedCallsign: string | null;
  onSelectCallsign: (callsign: string | null) => void;
  followFlight: boolean;
  onToggleFollowFlight: () => void;
  onOpenValidation: () => void;
  adjustedSavings?: { pct: number; usd: number; delayMin: number };
  safety: SafetyState;
  onOpenNotam: () => void;
  onCollapse: () => void;
}

type FlightFilter = "all" | "saved" | "rerouted" | "blocked";

const FILTERS: [FlightFilter, string][] = [
  ["all", "All"],
  ["blocked", "Blocked"],
  ["rerouted", "Rerouted"],
  ["saved", "Unchanged"],
];

const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const pow10 = (exp: number) => `10⁻${String(exp).replace(/\d/g, (d) => SUPERSCRIPT[Number(d)])}`;

const STATUS_LABEL: Record<FlightPathResult["daos_status"], string> = {
  CLEAR: "Clear",
  REROUTED: "Rerouted",
  HELD: "Held",
};

const ACTION_LABEL: Record<FlightPathResult["reroute_type"], string> = {
  NONE: "No change",
  VERTICAL_STEP: "Level change",
  SPEED_SHIFT: "Speed change",
  LATERAL_DETOUR: "Lateral detour",
  HOLD_RELEASE: "Hold, then release",
};

const PLAN_COLUMNS: [PlanSafety["plan"], string][] = [
  ["do_nothing", "Do nothing"],
  ["static", "Static"],
  ["dynamic", "4D plan"],
];

const fmtKm = (km: number | null) => (km === null ? "none" : `${Math.round(km).toLocaleString()} km`);

/** The plan, the static closure and doing nothing, replayed on debris none of them saw */
const SafetyCheckTable: React.FC<{ check: SafetyCheck; riskLabel: string }> = ({ check, riskLabel }) => {
  const byPlan = Object.fromEntries(check.plans.map((p) => [p.plan, p])) as Record<PlanSafety["plan"], PlanSafety>;
  const rows: [string, string, (p: PlanSafety) => string, (p: PlanSafety) => boolean][] = [
    ["Flying", "Flights in the air during the hour", (p) => String(p.flights_flying), () => false],
    [
      `Over ${riskLabel}`,
      "Flights whose impact probability, re-scored on the new run, is over the target",
      (p) => String(p.flights_over_target),
      (p) => p.flights_over_target > 0,
    ],
    [
      "Debris < 5 NM",
      "Flights a hazardous fragment came within 5 NM across and 1,000 ft vertically of",
      (p) => String(p.flights_within_separation),
      (p) => p.flights_within_separation > 0,
    ],
    [
      "Nearest debris",
      "Closest hazardous fragment within 1,000 ft vertically of any flight",
      (p) => fmtKm(p.closest_km),
      () => false,
    ],
  ];
  return (
    <div className="check-detail">
      <table className="check-table">
        <thead>
          <tr>
            <th />
            {PLAN_COLUMNS.map(([id, label]) => (
              <th key={id} className={id === "dynamic" ? "strong" : ""}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, hint, value, bad]) => (
            <tr key={label}>
              <td title={hint}>{label}</td>
              {PLAN_COLUMNS.map(([id]) => (
                <td key={id} className={`mono ${bad(byPlan[id]) ? "text-bad" : ""}`}>
                  {value(byPlan[id])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="note">
        <span className={check.contained_pct >= check.containment_target_pct ? "" : "text-warn"}>
          {check.contained_pct}% of the debris stayed inside the 4D volumes
        </span>{" "}
        (target {check.containment_target_pct}%). New run: {check.check_fragments.toLocaleString()} fragments, new
        seed, sampled every {check.sample_interval_s} s.
      </p>
    </div>
  );
};

const ReopenGanttChart: React.FC<{
  schedule: BandReopenInfo[];
  currentTimeMin: number;
}> = ({ schedule, currentTimeMin }) => {
  const width = 280;
  const rowH = 18;
  const leftPad = 74;
  const chartW = width - leftPad - 6;
  const rowsH = schedule.length * rowH;
  const height = rowsH + 16;
  const playX = leftPad + (Math.min(60, Math.max(0, currentTimeMin)) / 60) * chartW;

  return (
    <svg width="100%" viewBox={`0 0 ${width} ${height}`} style={{ display: "block" }}>
      {[0, 15, 30, 45, 60].map((tick) => {
        const x = leftPad + (tick / 60) * chartW;
        return (
          <text
            key={tick}
            x={x}
            y={height - 2}
            textAnchor={tick === 0 ? "start" : tick === 60 ? "end" : "middle"}
            fill="#6e6e78"
            fontSize="8.5"
            fontFamily="var(--font-mono)"
          >
            {tick}
          </text>
        );
      })}

      {schedule.map((band, idx) => {
        const y = idx * rowH;
        const startMin = band.first_active_min ?? 0;
        const endMin = band.first_active_min === null ? 0 : band.reopen_min;
        const x1 = leftPad + (startMin / 60) * chartW;
        const barW = Math.max(0, ((endMin - startMin) / 60) * chartW);
        return (
          <g key={band.band_id}>
            <text x={0} y={y + 11} fill="#a0a0a8" fontSize="9.5" fontFamily="var(--font-mono)">
              {band.band_label}
            </text>
            <rect x={leftPad} y={y + 4} width={chartW} height={8} rx={1.5} fill="rgba(255,255,255,0.05)" />
            {barW > 0 && (
              <rect x={x1} y={y + 4} width={barW} height={8} rx={1.5} fill="#e5534b" fillOpacity={0.8} />
            )}
          </g>
        );
      })}

      <line x1={playX} y1={0} x2={playX} y2={rowsH + 2} stroke="#ececee" strokeWidth={1.25} />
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
  adjustedSavings,
  safety,
  onOpenNotam,
  onCollapse,
}) => {
  const [filter, setFilter] = useState<FlightFilter>("all");
  const [showMore, setShowMore] = useState(false);
  const [showCheck, setShowCheck] = useState(false);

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
  const threshold = sim?.engine_metrics.risk_threshold_pc ?? 1e-7;
  const riskExp = Math.round(-Math.log10(threshold));
  const openPct = econ ? (adjustedSavings ? adjustedSavings.pct : econ.volume_hours_saved_pct) : null;

  return (
    <aside className="right-rail glass-panel">
      <header className="panel-header">
        <span className="panel-title">Results</span>
        <button className="icon-btn small" onClick={onCollapse} title="Hide panel" aria-label="Hide panel">
          <PanelRightClose size={14} />
        </button>
      </header>

      <section className="panel-section">
        <div className="headline">{openPct !== null ? `${openPct}%` : "--"}</div>
        <div className="headline-sub">of the static closure's airspace stays open</div>
        <div className="meter">
          <div className="meter-fill" style={{ width: `${Math.min(100, openPct ?? 0)}%` }} />
        </div>
        {econ && (
          <ul className="facts">
            <li>
              <strong className="mono">
                {econ.flights_kept_operational} of {econ.static_blocked_flights}
              </strong>{" "}
              blocked flights keep flying
            </li>
            <li className={econ.risk_compliant ? "ok" : "bad"}>
              <span className="dot" />
              {econ.risk_compliant
                ? `Every flight below Pc ${pow10(riskExp)}`
                : `${econ.risk_violations} flight${econ.risk_violations === 1 ? "" : "s"} above Pc ${pow10(riskExp)}`}
            </li>
            <li className={safety.check ? (safety.check.passed ? "ok" : "bad") : "pending"}>
              <span className="dot" />
              {safety.check ? (
                <button
                  className="link fact-link"
                  onClick={() => setShowCheck((v) => !v)}
                  aria-expanded={showCheck}
                  title="Replay this plan, the static closure and doing nothing on a new Monte Carlo run"
                >
                  {safety.check.passed
                    ? "Holds on an independent run"
                    : `Independent run: ${
                        safety.check.plans.find((p) => p.plan === "dynamic")?.flights_over_target ?? 0
                      } flights over target`}
                  <ChevronRight size={11} className={showCheck ? "rot" : ""} />
                </button>
              ) : safety.loading ? (
                "Checking against an independent run…"
              ) : (
                <span title={safety.error ?? undefined}>Independent check unavailable</span>
              )}
            </li>
          </ul>
        )}
        {showCheck && safety.check && <SafetyCheckTable check={safety.check} riskLabel={`Pc ${pow10(riskExp)}`} />}
      </section>

      {selectedFlight && (
        <section className="panel-section flight-detail">
          <div className="row-between">
            <span className="mono strong">
              {selectedFlight.callsign}{" "}
              <span className="muted">
                {selectedFlight.origin}→{selectedFlight.destination}
              </span>
            </span>
            <div className="row-gap">
              <button
                className={`chip ${followFlight ? "on" : ""}`}
                onClick={onToggleFollowFlight}
                title="Chase camera (C)"
              >
                <Video size={11} />
                {followFlight ? "Following" : "Follow"}
              </button>
              <button className="icon-btn small" onClick={() => onSelectCallsign(null)} title="Close" aria-label="Close">
                <X size={13} />
              </button>
            </div>
          </div>
          <dl className="kv">
            <dt>Aircraft</dt>
            <dd>
              {selectedFlight.airline} · {selectedFlight.aircraft_type} · FL{selectedFlight.cruise_fl}
            </dd>
            <dt>Static closure</dt>
            <dd>{selectedFlight.static_status === "BLOCKED" ? "Blocked" : "Not affected"}</dd>
            <dt>Dynamic</dt>
            <dd>{ACTION_LABEL[selectedFlight.reroute_type]}</dd>
            <dt>Pc</dt>
            <dd className="mono">
              {selectedFlight.unmitigated_risk_pc.toExponential(1)} →{" "}
              <span className={selectedFlight.max_risk_pc >= threshold ? "text-bad" : ""}>
                {selectedFlight.max_risk_pc.toExponential(1)}
              </span>
            </dd>
            <dt>Saved</dt>
            <dd className="mono">
              {selectedFlight.delay_saved_min} min · ${selectedFlight.cost_saved_usd.toLocaleString()}
            </dd>
          </dl>
          <p className="note">{selectedFlight.reroute_note}</p>
        </section>
      )}

      <section className="panel-section">
        <div className="section-label">
          <span>Band closures</span>
          <span className="muted">{(sim?.reentry_window?.half_width_min ?? 0) > 0 ? "min after window opens" : "minutes after breakup"}</span>
        </div>
        {sim && <ReopenGanttChart schedule={sim.band_reopen_schedule} currentTimeMin={currentTimeMin} />}
      </section>

      <section className="panel-section grow">
        <div className="section-label">
          <span>Flights</span>
          <span className="muted mono">{filteredFlights.length}</span>
        </div>
        <nav className="text-tabs">
          {FILTERS.map(([id, label]) => (
            <button key={id} className={filter === id ? "on" : ""} onClick={() => setFilter(id)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="flight-list">
          {filteredFlights.map((f) => {
            const isSel = selectedCallsign === f.callsign;
            return (
              <button
                key={f.callsign}
                className={`flight-row ${isSel ? "selected" : ""}`}
                onClick={() => onSelectCallsign(isSel ? null : f.callsign)}
                title={f.reroute_note}
              >
                <span className="mono strong">{f.callsign}</span>
                <span className="muted mono">
                  {f.origin}→{f.destination}
                </span>
                <span className={`status status-${f.daos_status.toLowerCase()}`}>{STATUS_LABEL[f.daos_status]}</span>
              </button>
            );
          })}
        </div>
      </section>

      {econ && sim && (
        <section className="panel-section">
          <button className="disclosure" onClick={() => setShowMore((v) => !v)} aria-expanded={showMore}>
            <ChevronRight size={12} className={showMore ? "rot" : ""} />
            More numbers
          </button>
          {showMore && (
            <dl className="kv">
              <dt>Delay avoided</dt>
              <dd className="mono">
                {Math.round(adjustedSavings ? adjustedSavings.delayMin : econ.delay_minutes_saved).toLocaleString()} min
              </dd>
              <dt>Airline savings (est.)</dt>
              <dd className="mono">
                ${(adjustedSavings ? adjustedSavings.usd : econ.total_economic_savings_usd).toLocaleString()}
              </dd>
              <dt>CO₂ avoided (est.)</dt>
              <dd className="mono">{(econ.co2_saved_kg / 1000).toFixed(1)} t</dd>
              <dt>Highest flight Pc</dt>
              <dd className="mono">{econ.max_aircraft_risk_pc.toExponential(1)}</dd>
              <dt>Compute time</dt>
              <dd className="mono">{sim.engine_metrics.compute_time_ms} ms</dd>
            </dl>
          )}
        </section>
      )}

      <footer className="panel-footer">
        <button className="btn-action" onClick={onOpenNotam}>
          <FileText size={13} />
          <span>Export NOTAM</span>
        </button>
      </footer>
    </aside>
  );
};
