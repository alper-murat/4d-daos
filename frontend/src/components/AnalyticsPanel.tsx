import React, { useMemo, useState } from "react";
import { ChevronRight, FileText, PanelRightClose, Video, X } from "lucide-react";
import type { BandReopenInfo, FlightPathResult, PlanSafety, SafetyCheck, SimulationResponse } from "../types";
import { closedSeries, SLOT_MIN } from "../closure";
import { fmtMiss, fmtSimTime, nearMissKept } from "../utils/nearMiss";
import { bandHex } from "../bandColors";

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
  // A band waiting for the controller's release (its label): the headline is the plan's, not a guess
  awaitingApproval?: string | null;
  safety: SafetyState;
  /** Open the independent-check table regardless of the user's toggle (the guided tour). */
  forceShowCheck?: boolean;
  onOpenNotam: () => void;
  onCollapse: () => void;
  /** Play the moment a filed route would have met debris, on the map */
  onShowNearMiss?: (callsign: string) => void;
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

const NEAR_MISS_ROWS = 3;

/** Filed routes that debris of the independent run came within separation of */
const NearMissList: React.FC<{ check: SafetyCheck; onShow: (callsign: string) => void }> = ({ check, onShow }) => {
  const [all, setAll] = useState(false);
  const list = check.near_misses ?? [];
  if (list.length === 0) return null;
  const rows = all ? list : list.slice(0, NEAR_MISS_ROWS);
  return (
    <div className="near-miss-list">
      <div
        className="near-miss-head"
        title="On the independent run, a hazardous fragment came within 5 NM across and 1,000 ft vertically of these flights' filed routes. Click one to play it on the map."
      >
        Near-misses on filed routes
      </div>
      {rows.map((nm) => {
        const kept = nearMissKept(nm);
        return (
          <button key={nm.callsign} className="near-miss-row" onClick={() => onShow(nm.callsign)}>
            <span className="mono strong">{nm.callsign}</span>
            <span className="mono">
              {fmtMiss(nm.miss_km)} · {fmtSimTime(nm.time_min)}
            </span>
            <span className={kept ? "text-bad" : "near-miss-ok"}>
              {kept
                ? "still flies it"
                : nm.plan_status === "HELD"
                ? "held"
                : nm.plan_status === "REROUTED"
                ? "rerouted"
                : "clear"}
            </span>
          </button>
        );
      })}
      {list.length > NEAR_MISS_ROWS && (
        <button className="link near-miss-more" onClick={() => setAll((v) => !v)}>
          {all ? "Fewer" : `${list.length - NEAR_MISS_ROWS} more`}
        </button>
      )}
    </div>
  );
};

/** Share of the static closure's volume the 4D plan closes, slot by slot. Its mean is 100% minus the headline. */
const ClosedOverHourChart: React.FC<{ sim: SimulationResponse; currentTimeMin: number }> = ({
  sim,
  currentTimeMin,
}) => {
  const series = useMemo(() => closedSeries(sim), [sim]);
  const [hover, setHover] = useState<number | null>(null);
  const width = 280;
  const height = 104;
  const padL = 30;
  const padR = 6;
  const padT = 14;
  const padB = 14;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const x = (min: number) => padL + (min / 60) * plotW;
  const y = (share: number) => padT + (1 - Math.min(1, share)) * plotH;

  // Each slot is closed for its whole 2 minutes, so draw steps rather than a slope between slots
  let line = "";
  for (const p of series) {
    line += `${line ? "L" : "M"}${x(p.min).toFixed(1)},${y(p.share).toFixed(1)}H${x(p.min + SLOT_MIN).toFixed(1)}`;
  }
  const area = `${line}V${y(0)}H${x(0)}Z`;
  const peak = series.reduce((best, p) => (p.share > best.share ? p : best), series[0]);
  const meanPct = Math.round((100 * series.reduce((acc, p) => acc + p.share, 0)) / series.length);
  const playX = x(Math.min(60, Math.max(0, currentTimeMin)));
  const hovered = hover === null ? null : series[hover];
  const replanAt = sim.reentry_window?.replan_min ?? null;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const min = (((e.clientX - box.left) / box.width) * width - padL) / plotW * 60;
    setHover(Math.max(0, Math.min(series.length - 1, Math.floor(min / SLOT_MIN))));
  };

  return (
    <div className="closed-chart">
      <svg
        width="100%"
        viewBox={`0 0 ${width} ${height}`}
        style={{ display: "block" }}
        role="img"
        aria-label={`The 4D plan closes on average ${meanPct}% of the static closure's airspace, at most ${Math.round(
          peak.share * 100
        )}% at T+${peak.min} min. The static closure is 100% for the whole hour.`}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {[0, 0.5].map((v) => (
          <g key={v}>
            <line x1={padL} x2={width - padR} y1={y(v)} y2={y(v)} stroke="rgba(255,255,255,0.08)" strokeWidth={1} />
            <text x={padL - 4} y={y(v) + 3} textAnchor="end" fill="#86868f" fontSize="9.5" fontFamily="var(--font-mono)">
              {v * 100}%
            </text>
          </g>
        ))}
        <text x={padL - 4} y={y(1) + 3} textAnchor="end" fill="#86868f" fontSize="9.5" fontFamily="var(--font-mono)">
          100%
        </text>
        {[0, 15, 30, 45, 60].map((tick) => (
          <text
            key={tick}
            x={x(tick)}
            y={height - 2}
            textAnchor={tick === 0 ? "start" : tick === 60 ? "end" : "middle"}
            fill="#86868f"
            fontSize="9.5"
            fontFamily="var(--font-mono)"
          >
            {tick}
          </text>
        ))}

        <path d={area} fill="#338ced" fillOpacity={0.14} />
        {/* The static closure: every level, the whole hour */}
        <line
          x1={padL}
          x2={width - padR}
          y1={y(1)}
          y2={y(1)}
          stroke="#a0a0a8"
          strokeWidth={1.5}
          strokeDasharray="6 4"
        />
        <path d={line} fill="none" stroke="#338ced" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />

        {replanAt !== null && (
          <line x1={x(replanAt)} x2={x(replanAt)} y1={padT - 4} y2={y(0)} stroke="#c4b5fd" strokeWidth={1.5} />
        )}
        <line x1={playX} y1={padT - 4} x2={playX} y2={y(0)} stroke="#ececee" strokeWidth={1.25} />
        {hovered && (
          <line
            x1={x(hovered.min + SLOT_MIN / 2)}
            x2={x(hovered.min + SLOT_MIN / 2)}
            y1={padT - 4}
            y2={y(0)}
            stroke="rgba(255,255,255,0.35)"
            strokeWidth={1}
          />
        )}
      </svg>
      {hovered && (
        <div
          className="chart-tip"
          style={{ left: `${Math.min(80, Math.max(20, (x(hovered.min + SLOT_MIN / 2) / width) * 100))}%` }}
          aria-hidden="true"
        >
          <div className="muted">
            T+{hovered.min}–{hovered.min + SLOT_MIN} min
          </div>
          <div>
            <span className="key" style={{ background: "#338ced" }} />
            <strong className="mono">{Math.round(hovered.share * 100)}%</strong> <span className="muted">4D plan</span>
          </div>
          <div>
            <span className="key dashed" />
            <strong className="mono">100%</strong> <span className="muted">static</span>
          </div>
        </div>
      )}
      <div className="chart-legend">
        <span>
          <span className="key" style={{ background: "#338ced" }} />
          4D plan <span className="mono">avg {meanPct}% · peak {Math.round(peak.share * 100)}%</span>
        </span>
        <span>
          <span className="key dashed" />
          Static closure <span className="mono">100%</span>
        </span>
        {replanAt !== null && (
          <span>
            <span className="key replan" />
            Re-plan <span className="mono">T+{replanAt}</span>
          </span>
        )}
      </div>
      <table className="sr-only">
        <caption>Share of the static closure's airspace closed by the 4D plan</caption>
        <thead>
          <tr>
            <th>Minutes</th>
            <th>4D plan</th>
          </tr>
        </thead>
        <tbody>
          {series.map((p) => (
            <tr key={p.min}>
              <td>
                {p.min}–{p.min + SLOT_MIN}
              </td>
              <td>{Math.round(p.share * 100)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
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
            fill="#86868f"
            fontSize="9.5"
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
              <rect x={x1} y={y + 4} width={barW} height={8} rx={1.5} fill={bandHex(band.band_id)} fillOpacity={0.85} />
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
  awaitingApproval,
  safety,
  forceShowCheck = false,
  onOpenNotam,
  onCollapse,
  onShowNearMiss,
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
  const openPct = econ ? econ.volume_hours_saved_pct : null;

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
        {awaitingApproval && (
          <div className="headline-sub" style={{ color: "#facc15" }}>
            {awaitingApproval} awaiting release: this assumes it reopens now
          </div>
        )}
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
        {safety.check && onShowNearMiss && <NearMissList check={safety.check} onShow={onShowNearMiss} />}
        {(showCheck || forceShowCheck) && safety.check && <SafetyCheckTable check={safety.check} riskLabel={`Pc ${pow10(riskExp)}`} />}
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

      {sim && (
        <section className="panel-section">
          <div className="section-label">
            <span>Airspace closed</span>
            <span className="muted">share of static</span>
          </div>
          <ClosedOverHourChart sim={sim} currentTimeMin={currentTimeMin} />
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
                {Math.round(econ.delay_minutes_saved).toLocaleString()} min
              </dd>
              <dt>Airline savings (est.)</dt>
              <dd className="mono">
                ${econ.total_economic_savings_usd.toLocaleString()}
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
