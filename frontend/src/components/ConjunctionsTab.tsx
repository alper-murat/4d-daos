import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Eye, RefreshCw } from "lucide-react";
import type { Conjunction, ConjunctionStatus, ConjunctionsResponse } from "../types";
import { fmtUtc } from "./WatchlistTab";

/** Status: colour always with an icon and a word */
export const STATUS_COLOR: Record<ConjunctionStatus, string> = {
  act: "#ef4444",
  watch: "#fbbf24",
  low: "#10b981",
};
const STATUS_LABEL: Record<ConjunctionStatus, string> = { act: "Act", watch: "Watch", low: "Low" };
/** The manoeuvring object and the other one, on the globe and in the encounter plot */
export const PRIMARY_COLOR = "#22d3ee";
export const SECONDARY_COLOR = "#fb7185";

const StatusChip: React.FC<{ status: ConjunctionStatus }> = ({ status }) => {
  const Icon = status === "act" ? AlertTriangle : status === "watch" ? Eye : CheckCircle2;
  return (
    <span className={`status-chip ${status}`}>
      <Icon size={11} color={STATUS_COLOR[status]} />
      {STATUS_LABEL[status]}
    </span>
  );
};

/** "1 in 9,100", "1 in 6.2 million" */
export const fmtOdds = (pc: number): string => {
  if (!(pc > 1e-15)) return "under 1 in a thousand trillion";
  const n = 1 / pc;
  const sig = (x: number) => Number(x.toPrecision(2)).toLocaleString();
  if (n < 10) return `1 in ${n.toFixed(1)}`;
  if (n < 1e6) return `1 in ${sig(n)}`;
  if (n < 1e9) return `1 in ${sig(n / 1e6)} million`;
  if (n < 1e12) return `1 in ${sig(n / 1e9)} billion`;
  return `1 in ${sig(n / 1e12)} trillion`;
};

const fmtDist = (km: number): string => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`);

const fmtIn = (h: number): string => (h < 1 ? `in ${Math.max(1, Math.round(h * 60))} min` : `in ${h.toFixed(h < 10 ? 1 : 0)} h`);

const fmtLead = (min: number): string => (min < 90 ? `${Math.round(min)} min` : `${(min / 60).toFixed(1)} h`);

const fmtDv = (dv: number): string =>
  dv === 0 ? "No burn" : `${dv > 0 ? "Raise" : "Lower"} ${Math.abs(dv).toFixed(2)} m/s`;

const useWidth = (fallback: number): [React.RefObject<HTMLDivElement>, number] => {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth || fallback);
    const ro = new ResizeObserver(() => setW(el.clientWidth || fallback));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fallback]);
  return [ref, w];
};

/**
 * The encounter plane, seen along the relative velocity: the other object at the centre (its
 * disc is both objects' combined size), and where the manoeuvring one passes it, with its 1, 2
 * and 3 sigma uncertainty. A burn moves the pass point; the hollow dot is where it was.
 */
const EncounterPlot: React.FC<{ c: Conjunction; shift: [number, number]; dv: number }> = ({ c, shift, dv }) => {
  const [ref, width] = useWidth(240);
  const H = 176;
  const m0 = c.encounter.miss;
  const m1: [number, number] = [m0[0] + dv * shift[0], m0[1] + dv * shift[1]];
  const [[a, b], [, d]] = c.encounter.cov;
  // Principal axes of the covariance
  const tr = a + d;
  const det = a * d - b * b;
  const l1 = tr / 2 + Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const l2 = Math.max(1e-12, tr / 2 - Math.sqrt(Math.max(0, (tr * tr) / 4 - det)));
  const angle = Math.abs(b) < 1e-12 ? (a >= d ? 0 : Math.PI / 2) : Math.atan2(l1 - a, b);
  const s1 = Math.sqrt(l1);
  const s2 = Math.sqrt(l2);
  // Extent: the origin and both pass points with their 3-sigma ellipses
  const reach = 3 * s1;
  const xs = [0, m0[0] - reach, m0[0] + reach, m1[0] - reach, m1[0] + reach];
  const ys = [0, m0[1] - reach, m0[1] + reach, m1[1] - reach, m1[1] + reach];
  const pad = 10;
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);
  const scale = Math.min((width - 2 * pad) / spanX, (H - 2 * pad) / spanY);
  const cx = (Math.max(...xs) + Math.min(...xs)) / 2;
  const cy = (Math.max(...ys) + Math.min(...ys)) / 2;
  const px = (x: number) => width / 2 + (x - cx) * scale;
  const py = (y: number) => H / 2 - (y - cy) * scale;
  const hbrPx = (c.hbr_m / 1000) * scale;
  const enlarged = hbrPx < 3;
  // Scale bar: a round number of km near a quarter of the width
  const target = (width * 0.25) / scale;
  const mag = 10 ** Math.floor(Math.log10(target));
  const bar = [1, 2, 5, 10].map((k) => k * mag).reduce((best, v) => (Math.abs(v - target) < Math.abs(best - target) ? v : best));
  const deg = (-angle * 180) / Math.PI;
  return (
    <div className="chart-wrap" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label={`Encounter plane: passes ${fmtDist(Math.hypot(m1[0], m1[1]))} from the other object; uncertainty ${fmtDist(s1)} by ${fmtDist(s2)} (1 sigma)`}
        style={{ display: "block" }}
      >
        <rect x={0} y={0} width={width} height={H} rx={6} fill="rgba(255,255,255,0.02)" />
        {[3, 2, 1].map((k) => (
          <ellipse
            key={k}
            cx={px(m1[0])}
            cy={py(m1[1])}
            rx={k * s1 * scale}
            ry={k * s2 * scale}
            transform={`rotate(${deg} ${px(m1[0])} ${py(m1[1])})`}
            fill={PRIMARY_COLOR}
            fillOpacity={0.05 + 0.04 * (3 - k)}
            stroke={PRIMARY_COLOR}
            strokeOpacity={0.45}
            strokeWidth={1}
          />
        ))}
        {dv !== 0 && (
          <>
            <line
              x1={px(m0[0])}
              y1={py(m0[1])}
              x2={px(m1[0])}
              y2={py(m1[1])}
              stroke="var(--text-secondary)"
              strokeDasharray="3 3"
            />
            <circle cx={px(m0[0])} cy={py(m0[1])} r={4} fill="none" stroke="var(--text-secondary)" strokeWidth={1.5} />
          </>
        )}
        <circle cx={px(0)} cy={py(0)} r={Math.max(3, hbrPx)} fill={SECONDARY_COLOR} stroke="var(--bg-panel)" strokeWidth={1.5} />
        <circle cx={px(m1[0])} cy={py(m1[1])} r={4} fill={PRIMARY_COLOR} stroke="var(--bg-panel)" strokeWidth={2} />
        <line x1={pad} x2={pad + bar * scale} y1={H - 8} y2={H - 8} stroke="var(--text-muted)" strokeWidth={1.5} />
        <text x={pad} y={H - 13} className="chart-tick">
          {fmtDist(bar)}
        </text>
        {enlarged && (
          <text x={width - pad} y={H - 8} textAnchor="end" className="chart-tick">
            disc enlarged
          </text>
        )}
      </svg>
    </div>
  );
};

/** Probability against the burn, on a log scale, for the chosen lead; click to pick a burn. */
const BurnChart: React.FC<{
  grid: number[];
  pcs: number[];
  dv: number;
  pcAct: number;
  pcWatch: number;
  onPick: (i: number) => void;
}> = ({ grid, pcs, dv, pcAct, pcWatch, onPick }) => {
  const [ref, width] = useWidth(240);
  const [hover, setHover] = useState<number | null>(null);
  const H = 120;
  const m = { l: 34, r: 8, t: 8, b: 18 };
  const plotW = Math.max(10, width - m.l - m.r);
  const plotH = H - m.t - m.b;
  const floor = -12;
  const top = Math.max(-2, Math.ceil(Math.log10(Math.max(...pcs, 1e-12))));
  const lg = (p: number) => Math.max(floor, Math.log10(Math.max(p, 1e-30)));
  const x = (v: number) => m.l + ((v - grid[0]) / (grid[grid.length - 1] - grid[0])) * plotW;
  const y = (l: number) => m.t + ((top - l) / (top - floor)) * plotH;
  const path = `M${pcs.map((p, i) => `${x(grid[i]).toFixed(1)},${y(lg(p)).toFixed(1)}`).join("L")}`;
  const iNow = grid.findIndex((g) => Math.abs(g - dv) < 1e-6);
  const ticks: number[] = [];
  for (let l = top; l >= floor; l -= 2) ticks.push(l);
  const toIdx = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const v = grid[0] + ((e.clientX - rect.left - m.l) / plotW) * (grid[grid.length - 1] - grid[0]);
    let best = 0;
    grid.forEach((g, i) => {
      if (Math.abs(g - v) < Math.abs(grid[best] - v)) best = i;
    });
    return best;
  };
  const ref1 = (l: number, label: string, color: string) =>
    l <= top && l >= floor ? (
      <g>
        <line x1={m.l} x2={m.l + plotW} y1={y(l)} y2={y(l)} stroke={color} strokeOpacity={0.7} strokeDasharray="4 3" />
        <text x={m.l + plotW - 2} y={y(l) - 3} textAnchor="end" className="chart-tick strong-tick">
          {label}
        </text>
      </g>
    ) : null;
  return (
    <div className="chart-wrap" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label="Collision probability against the burn"
        style={{ display: "block", cursor: "pointer" }}
        onMouseMove={(e) => setHover(toIdx(e))}
        onMouseLeave={() => setHover(null)}
        onClick={(e) => onPick(toIdx(e))}
      >
        {ticks.map((l) => (
          <g key={l}>
            <line x1={m.l} x2={m.l + plotW} y1={y(l)} y2={y(l)} stroke="rgba(255,255,255,0.06)" />
            <text x={m.l - 5} y={y(l) + 3} textAnchor="end" className="chart-tick">
              {`1e${l}`}
            </text>
          </g>
        ))}
        {[-1, -0.5, 0, 0.5, 1].map((v, i) => (
          <text
            key={v}
            x={x(v)}
            y={H - 4}
            textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"}
            className="chart-tick"
          >
            {v === 0 ? "0" : `${v > 0 ? "+" : "−"}${Math.abs(v)}`}
          </text>
        ))}
        {ref1(Math.log10(pcAct), "act", STATUS_COLOR.act)}
        {ref1(Math.log10(pcWatch), "watch", STATUS_COLOR.watch)}
        <path d={path} fill="none" stroke={PRIMARY_COLOR} strokeWidth={2} strokeLinejoin="round" />
        {iNow >= 0 && (
          <>
            <line x1={x(dv)} x2={x(dv)} y1={m.t} y2={m.t + plotH} stroke="var(--text-secondary)" />
            <circle cx={x(dv)} cy={y(lg(pcs[iNow]))} r={4} fill={PRIMARY_COLOR} stroke="var(--bg-panel)" strokeWidth={2} />
          </>
        )}
        {hover !== null && (
          <line x1={x(grid[hover])} x2={x(grid[hover])} y1={m.t} y2={m.t + plotH} stroke="var(--text-muted)" strokeDasharray="2 3" />
        )}
      </svg>
      {hover !== null && (
        <div className="chart-tip" style={{ left: Math.min(Math.max(x(grid[hover]), 70), width - 70), top: 0 }}>
          <span className="mono">{fmtDv(grid[hover])}</span> · {fmtOdds(pcs[hover])}
        </div>
      )}
    </div>
  );
};

const Detail: React.FC<{ c: Conjunction; data: ConjunctionsResponse }> = ({ c, data }) => {
  const grid = data.dv_grid_ms;
  const zero = grid.findIndex((g) => g === 0);
  const firstAvailable = Math.max(0, c.burns.findIndex((b) => b.available));
  const [lead, setLead] = useState(firstAvailable);
  const [dvIdx, setDvIdx] = useState(zero);
  useEffect(() => {
    setLead(Math.max(0, c.burns.findIndex((b) => b.available)));
    setDvIdx(zero);
  }, [c.id, zero]); // eslint-disable-line react-hooks/exhaustive-deps
  const burn = c.burns[lead];
  const dv = burn.available ? grid[dvIdx] : 0;
  const pcNow = burn.available ? burn.pc[dvIdx] : c.pc;
  const missNow = burn.available ? burn.miss_km[dvIdx] : c.miss_km;
  // The smallest burn that takes it under the watch line (raising wins a tie)
  const smallest = useMemo(() => {
    if (!burn.available || c.pc < data.pc_watch) return null;
    let best: number | null = null;
    burn.pc.forEach((p, i) => {
      if (p >= data.pc_watch) return;
      if (best === null || Math.abs(grid[i]) < Math.abs(grid[best]) - 1e-9 || (Math.abs(Math.abs(grid[i]) - Math.abs(grid[best])) < 1e-9 && grid[i] > 0)) {
        best = i;
      }
    });
    return best;
  }, [burn, c.pc, data.pc_watch, grid]);
  const burnUtc = new Date(Date.parse(c.tca_utc) - burn.lead_min * 60000).toISOString();

  return (
    <section className="panel-section conj-detail">
      <div className="row-between">
        <span className="strong conj-names">
          <span className="conj-dot" style={{ background: PRIMARY_COLOR }} />
          {c.primary.name}
        </span>
        <StatusChip status={c.status} />
      </div>
      <span className="strong conj-names">
        <span className="conj-dot" style={{ background: SECONDARY_COLOR }} />
        {c.secondary.name}
      </span>
      <div className="kv-grid">
        <span className="muted">Closest</span>
        <span className="mono">
          {fmtUtc(c.tca_utc)} · {fmtIn(c.hours_to_tca)}
        </span>
        <span className="muted">Miss</span>
        <span className="mono">
          {fmtDist(c.miss_km)} <span className="muted">at {c.rel_speed_kms.toFixed(1)} km/s, {Math.round(c.alt_km)} km up</span>
        </span>
        <span className="muted">Chance</span>
        <span className="mono strong">
          {fmtOdds(c.pc)} <span className="muted">({c.pc.toExponential(1)})</span>
        </span>
        <span className="muted">Uncertainty</span>
        <span className="mono">
          {fmtDist(c.sigma_km[0])} × {fmtDist(c.sigma_km[1])} <span className="muted">1σ, both objects</span>
        </span>
      </div>
      <EncounterPlot c={c} shift={burn.shift_km_per_ms} dv={dv} />
      <p className="note small-note">
        Seen along the relative velocity: <span style={{ color: SECONDARY_COLOR }}>●</span> {c.secondary.name} at the centre,
        sized to both objects ({Math.round(c.hbr_m)} m); <span style={{ color: PRIMARY_COLOR }}>●</span> where{" "}
        {c.primary.name} passes it, with 1, 2 and 3σ rings.
      </p>

      <div className="section-label chart-label">
        <span>Avoidance burn by {c.primary.name}</span>
      </div>
      <div className="segmented full">
        {c.burns.map((b, i) => (
          <button
            key={b.orbits}
            className={`seg ${lead === i ? "on" : ""}`}
            disabled={!b.available}
            onClick={() => setLead(i)}
            title={
              b.available
                ? `Burn ${b.orbits} orbits (${fmtLead(b.lead_min)}) before the close approach`
                : "The close approach is sooner than this"
            }
          >
            {fmtLead(b.lead_min)}
          </button>
        ))}
      </div>
      <label className="slider-row">
        <span className="slider-label">
          <span>{fmtDv(dv)}</span>
          <span className="mono">{fmtUtc(burnUtc)}</span>
        </span>
        <input
          type="range"
          min={0}
          max={grid.length - 1}
          step={1}
          value={dvIdx}
          disabled={!burn.available}
          onChange={(e) => setDvIdx(parseInt(e.target.value, 10))}
          aria-label="Burn size, lower to raise"
        />
      </label>
      <div className="kv-grid">
        <span className="muted">Chance</span>
        <span className="mono">
          {fmtOdds(c.pc)} → <span className="strong">{fmtOdds(pcNow)}</span>
        </span>
        <span className="muted">Miss</span>
        <span className="mono">
          {fmtDist(c.miss_km)} → <span className="strong">{fmtDist(missNow)}</span>
        </span>
      </div>
      {smallest !== null ? (
        <div className="meta-line">
          <span>Smallest burn below 1 in a million: {fmtDv(grid[smallest]).toLowerCase()}</span>
          <button className="link" onClick={() => setDvIdx(smallest)}>
            Use
          </button>
        </div>
      ) : (
        c.pc < data.pc_watch && <div className="meta-line">Already below 1 in a million: no burn needed</div>
      )}
      <BurnChart grid={grid} pcs={burn.pc} dv={dv} pcAct={data.pc_act} pcWatch={data.pc_watch} onPick={setDvIdx} />
      <p className="note small-note">
        Chance of collision against the burn (m/s, lower ← → raise). The dashed lines are where operators act (1 in
        10,000) and stop watching (1 in a million).
      </p>
    </section>
  );
};

interface ConjunctionsTabProps {
  data: ConjunctionsResponse | null;
  loading: boolean;
  error: string | null;
  onScreen: () => void;
  onClear: () => void;
  breakupLabel: string | null;
  includeBreakup: boolean;
  onToggleBreakup: () => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}

/** Where the two-line elements came from, as the backend reports it. */
const elementsSource = (source: string): string => {
  if (source === "satnogs-live") return "SatNOGS live (Space-Track)";
  if (source === "satnogs-cached") return "SatNOGS cached (Space-Track)";
  if (source === "bundled-snapshot") return "bundled offline snapshot";
  return source;
};

export const ConjunctionsTab: React.FC<ConjunctionsTabProps> = ({
  data,
  loading,
  error,
  onScreen,
  onClear,
  breakupLabel,
  includeBreakup,
  onToggleBreakup,
  selectedId,
  onSelect,
}) => {
  const [showAll, setShowAll] = useState(false);
  const selected = data?.conjunctions.find((c) => c.id === selectedId) ?? null;
  const list = data ? (showAll ? data.conjunctions : data.conjunctions.slice(0, 10)) : [];

  const row = (c: Conjunction) => (
    <button
      key={c.id}
      className={`watch-item ${c.id === selectedId ? "on conj-on" : ""}`}
      onClick={() => onSelect(c.id === selectedId ? null : c.id)}
      title="Show this close approach and plan an avoidance burn"
    >
      <span className="row-between">
        <span className="strong conj-row-name">{c.primary.name}</span>
        <StatusChip status={c.status} />
      </span>
      <span className="muted conj-row-name">× {c.secondary.name}</span>
      <span className="row-between">
        <span className="muted mono">
          {fmtDist(c.miss_km)} · {c.rel_speed_kms.toFixed(1)} km/s · {fmtIn(c.hours_to_tca)}
        </span>
        <span className="mono">{fmtOdds(c.pc)}</span>
      </span>
    </button>
  );

  return (
    <>
      <section className="panel-section">
        <div className="section-label">
          <span>Close approaches, next 24 h</span>
          {loading && <RefreshCw size={11} className="spin muted" />}
          {data && !loading && (
            <button className="link" onClick={onClear}>
              Clear
            </button>
          )}
        </div>
        {breakupLabel && (
          <div className="field-row">
            <span>
              With the breakup cloud <span className="muted">· {breakupLabel}</span>
            </span>
            <button
              className={`switch ${includeBreakup ? "on" : ""}`}
              role="switch"
              aria-checked={includeBreakup}
              aria-label="Screen the breakup's fragments too"
              onClick={onToggleBreakup}
            >
              <span className="switch-knob" />
            </button>
          </div>
        )}
        {!data ? (
          <>
            <button className="btn-action primary" onClick={onScreen} disabled={loading}>
              {loading ? "Screening…" : "Screen tracked objects"}
            </button>
            <p className="note">
              Every tracked object's position, every 30 s for the next day, by SGP4 from its two-line elements; every
              pair passing within 5 km, with its chance of collision.
            </p>
          </>
        ) : (
          <>
            <div className="kv-grid">
              <span className="muted">Screened</span>
              <span className="mono">
                {data.screened_count.toLocaleString()} objects
                {data.fragment_count > 0 && ` + ${data.fragment_count.toLocaleString()} fragments`}
              </span>
              <span className="muted">Within 5 km</span>
              <span className="mono">{data.encounter_count.toLocaleString()}</span>
              <span className="muted">Above 1 in 10k</span>
              <span className="mono strong" style={{ color: data.act_count > 0 ? STATUS_COLOR.act : undefined }}>
                {data.act_count}
              </span>
              <span className="muted">Above 1 in 1M</span>
              <span className="mono">{data.watch_count}</span>
            </div>
            <div className="meta-line">
              <span>
                From {fmtUtc(data.start_utc)} · elements: {elementsSource(data.source)} · {data.compute_s.toFixed(1)} s
              </span>
            </div>
          </>
        )}
        {error && <p className="note warn">{error}</p>}
      </section>

      {data && selected && <Detail c={selected} data={data} />}

      {data && (
        <section className="panel-section">
          <div className="section-label">
            <span>Most likely first</span>
            <span className="muted mono">
              {list.length} of {data.encounter_count.toLocaleString()}
            </span>
          </div>
          <div className="watch-list">{list.map(row)}</div>
          {data.conjunctions.length > 10 && (
            <button className="link" onClick={() => setShowAll((s) => !s)}>
              {showAll ? "Show fewer" : `Show ${data.conjunctions.length - 10} more`}
            </button>
          )}
          <p className="note">
            Two-line elements carry no uncertainty, so each object's is modelled from the age of its elements (0.4 km
            along-track at publication, growing about 1 km a day). Sizes are assumed: 50 m for the ISS, 2.5 m for other
            satellites. Pairs moving together (docked, in formation, just released) are left out. SatNOGS follows
            satellites; debris and rocket bodies need Space-Track's full catalog, so the only debris here is a simulated
            breakup cloud, when one is on.
          </p>
        </section>
      )}
    </>
  );
};
