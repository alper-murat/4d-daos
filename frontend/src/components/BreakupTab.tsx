import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, RefreshCw, RotateCcw } from "lucide-react";
import type { BreakupEventKey, BreakupReentry, OrbitalBreakup } from "../types";
import {
  type CloudModel,
  type GabbardPoint,
  FRAGMENT_ID_BASE,
  fmtSinceBreakup,
  gabbard,
  hoursToSlider,
  inOrbitAt,
  sliderToHours,
} from "../breakup";
import { fmtLatLon, fmtUtc } from "./WatchlistTab";

/** Cloud on the globe and its count curve; Gabbard apogee and perigee (validated pair). */
export const CLOUD_COLOR = "#fb923c";
const APOGEE_COLOR = "#338ced";
const PERIGEE_COLOR = "#e76624";

const EVENT_OPTIONS: { key: BreakupEventKey; label: string; alt: number; title: string }[] = [
  {
    key: "asat",
    label: "ASAT test",
    alt: 480,
    title: "A missile destroys a 1,750 kg satellite, like Russia's Cosmos 1408 test in 2021",
  },
  {
    key: "collision",
    label: "Collision",
    alt: 790,
    title: "Two satellites collide at 11.7 km/s, like Iridium 33 and Cosmos 2251 in 2009",
  },
  {
    key: "explosion",
    label: "Explosion",
    alt: 800,
    title: "A spent upper stage explodes from leftover propellant",
  },
];

const FRAGMENT_PREFIX: Record<BreakupEventKey, string> = {
  asat: "ASAT DEB",
  collision: "COLLISION DEB",
  explosion: "R/B DEB",
};

export const fragmentName = (event: BreakupEventKey, id: number): string =>
  `${FRAGMENT_PREFIX[event]} ${String(id - FRAGMENT_ID_BASE + 1).padStart(4, "0")}`;

/** "2.5 min", "5.2 h", "3.4 days" */
const fmtAfter = (h: number): string => {
  if (h < 1) return `${(h * 60).toFixed(h * 60 < 10 ? 1 : 0)} min`;
  if (h < 48) return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
  return `${(h / 24).toFixed(1)} days`;
};

const useElementWidth = (fallback: number): [React.RefObject<HTMLDivElement>, number] => {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth || fallback);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || fallback));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fallback]);
  return [ref, width];
};

const X_TICKS: [number, string][] = [
  [1 / 60, "1 min"],
  [1, "1 h"],
  [24, "1 day"],
  [720, "1 mo"],
  [8760, "1 yr"],
];

/** Fragments still in orbit against time since the breakup (log time); click to jump there. */
const InOrbitChart: React.FC<{
  breakup: OrbitalBreakup;
  model: CloudModel;
  p: number;
  onScrub: (p: number) => void;
}> = ({ breakup, model, p, onScrub }) => {
  const [wrapRef, width] = useElementWidth(248);
  const [hoverP, setHoverP] = useState<number | null>(null);
  const H = 104;
  const m = { l: 34, r: 8, t: 8, b: 18 };
  const total = breakup.fragment_count;
  const plotW = Math.max(10, width - m.l - m.r);
  const plotH = H - m.t - m.b;
  const x = (q: number) => m.l + q * plotW;
  const y = (n: number) => m.t + (1 - n / Math.max(1, total)) * plotH;

  const line = breakup.in_orbit.map(([h, n]) => `${x(hoursToSlider(h)).toFixed(1)},${y(n).toFixed(1)}`);
  const linePath = `M${line.join("L")}`;
  const areaPath = `${linePath}L${x(1).toFixed(1)},${y(0)}L${x(0)},${y(0)}Z`;
  const yTicks = [0, Math.round(total / 2), total];

  const nowCount = inOrbitAt(model, sliderToHours(p));
  const hoverH = hoverP === null ? null : sliderToHours(hoverP);
  const hoverCount = hoverH === null ? 0 : inOrbitAt(model, hoverH);

  const toP = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - rect.left - m.l) / plotW));
  };

  return (
    <div className="chart-wrap" ref={wrapRef}>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label={`Fragments in orbit: ${total} at the breakup, ${breakup.down_within_day} down within a day, ${breakup.down_within_year} within a year`}
        onMouseMove={(e) => setHoverP(toP(e))}
        onMouseLeave={() => setHoverP(null)}
        onClick={(e) => onScrub(toP(e))}
        style={{ cursor: "pointer", display: "block" }}
      >
        {yTicks.map((n) => (
          <g key={n}>
            <line x1={m.l} x2={m.l + plotW} y1={y(n)} y2={y(n)} stroke="rgba(255,255,255,0.06)" />
            <text x={m.l - 5} y={y(n) + 3} textAnchor="end" className="chart-tick">
              {n.toLocaleString()}
            </text>
          </g>
        ))}
        {X_TICKS.map(([h, label], i) => (
          <text
            key={label}
            x={x(hoursToSlider(h))}
            y={H - 4}
            textAnchor={i === 0 ? "start" : i === X_TICKS.length - 1 ? "end" : "middle"}
            className="chart-tick"
          >
            {label}
          </text>
        ))}
        <path d={areaPath} fill={CLOUD_COLOR} fillOpacity={0.12} />
        <path d={linePath} fill="none" stroke={CLOUD_COLOR} strokeWidth={2} strokeLinejoin="round" />
        <line x1={x(p)} x2={x(p)} y1={m.t} y2={m.t + plotH} stroke="var(--text-secondary)" strokeWidth={1} />
        <circle cx={x(p)} cy={y(nowCount)} r={4} fill={CLOUD_COLOR} stroke="var(--bg-panel)" strokeWidth={2} />
        {hoverP !== null && (
          <line
            x1={x(hoverP)}
            x2={x(hoverP)}
            y1={m.t}
            y2={m.t + plotH}
            stroke="var(--text-muted)"
            strokeDasharray="2 3"
          />
        )}
      </svg>
      {hoverP !== null && hoverH !== null && (
        <div
          className="chart-tip"
          style={{ left: Math.min(Math.max(x(hoverP), 60), width - 60), top: 0 }}
        >
          <span className="mono">{fmtSinceBreakup(hoverH)}</span> · {hoverCount.toLocaleString()} in orbit
        </div>
      )}
    </div>
  );
};

const niceStep = (span: number, target: number): number => {
  const raw = span / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const r = raw / mag;
  return (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10) * mag;
};

const percentile = (vals: number[], q: number): number => {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))];
};

/**
 * Gabbard diagram: each fragment's apogee and perigee against its orbital period. Right after
 * the breakup it is an X through the parent's orbit; drag pulls the perigees down and the arms
 * shorten as fragments come down. Axes stay fixed at the breakup's spread (the middle 90% of
 * fragments, so the few kicked hardest don't flatten the rest) so the change shows.
 */
const GabbardChart: React.FC<{ breakup: OrbitalBreakup; model: CloudModel; tHours: number }> = ({
  breakup,
  model,
  tHours,
}) => {
  const [wrapRef, width] = useElementWidth(248);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ pt: GabbardPoint; x: number } | null>(null);
  const H = 168;
  const m = { l: 38, r: 8, t: 8, b: 18 };
  const plotW = Math.max(10, width - m.l - m.r);
  const plotH = H - m.t - m.b;

  const domain = useMemo(() => {
    const start = gabbard(model, 0);
    const periods = start.map((g) => g.periodMin);
    const xMin = Math.floor(percentile(periods, 0.05) / 5) * 5;
    const xMax = Math.ceil(percentile(periods, 0.95) / 5) * 5;
    const yMax = Math.ceil(percentile(start.map((g) => g.apogeeKm), 0.95) / 200) * 200;
    return { xMin, xMax: Math.max(xMax, xMin + 5), yMin: 0, yMax: Math.max(yMax, 200) };
  }, [model]);

  const points = useMemo(() => gabbard(model, tHours), [model, tHours]);

  const sx = (v: number) => m.l + ((v - domain.xMin) / (domain.xMax - domain.xMin)) * plotW;
  const sy = (v: number) => m.t + (1 - (v - domain.yMin) / (domain.yMax - domain.yMin)) * plotH;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, H);
    ctx.font = "9.5px Inter, system-ui, sans-serif";

    // Grid and ticks
    const yStep = niceStep(domain.yMax - domain.yMin, 4);
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let v = domain.yMin; v <= domain.yMax + 1e-6; v += yStep) {
      const py = Math.round(sy(v)) + 0.5;
      ctx.strokeStyle = "rgba(255,255,255,0.06)";
      ctx.beginPath();
      ctx.moveTo(m.l, py);
      ctx.lineTo(m.l + plotW, py);
      ctx.stroke();
      ctx.fillStyle = "#6e6e78";
      ctx.fillText(v.toLocaleString(), m.l - 5, py);
    }
    const xStep = niceStep(domain.xMax - domain.xMin, 4);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    for (let v = Math.ceil(domain.xMin / xStep) * xStep; v <= domain.xMax + 1e-6; v += xStep) {
      ctx.fillStyle = "#6e6e78";
      ctx.fillText(String(Math.round(v)), sx(v), H - 4);
    }
    // Where fragments are counted down
    const downY = Math.round(sy(120)) + 0.5;
    ctx.strokeStyle = "rgba(255,255,255,0.28)";
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(m.l, downY);
    ctx.lineTo(m.l + plotW, downY);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.save();
    ctx.beginPath();
    ctx.rect(m.l, m.t, plotW, plotH);
    ctx.clip();
    const dot = (px: number, py: number) => {
      ctx.moveTo(px + 1.5, py);
      ctx.arc(px, py, 1.5, 0, Math.PI * 2);
    };
    ctx.globalAlpha = 0.8;
    ctx.fillStyle = APOGEE_COLOR;
    ctx.beginPath();
    for (const g of points) dot(sx(g.periodMin), sy(g.apogeeKm));
    ctx.fill();
    ctx.fillStyle = PERIGEE_COLOR;
    ctx.beginPath();
    for (const g of points) dot(sx(g.periodMin), sy(g.perigeeKm));
    ctx.fill();
    ctx.globalAlpha = 1;
    if (hover) {
      const live = points.find((g) => g.id === hover.pt.id);
      if (live) {
        const px = sx(live.periodMin);
        ctx.strokeStyle = "rgba(236,236,238,0.7)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px, sy(live.apogeeKm));
        ctx.lineTo(px, sy(live.perigeeKm));
        ctx.stroke();
        for (const [v, c] of [
          [live.apogeeKm, APOGEE_COLOR],
          [live.perigeeKm, PERIGEE_COLOR],
        ] as [number, string][]) {
          ctx.beginPath();
          ctx.arc(px, sy(v), 4, 0, Math.PI * 2);
          ctx.fillStyle = c;
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = "#111215";
          ctx.stroke();
        }
      }
    }
    ctx.restore();
    const downLabel = "120 km: down";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    const lw = ctx.measureText(downLabel).width;
    ctx.fillStyle = "rgba(17,18,21,0.85)";
    ctx.fillRect(m.l + plotW - lw - 6, downY - 14, lw + 6, 12);
    ctx.fillStyle = "#a0a0a8";
    ctx.fillText(downLabel, m.l + plotW - 3, downY - 8);
  }, [points, width, domain, hover]); // eslint-disable-line react-hooks/exhaustive-deps

  const onMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let best: GabbardPoint | null = null;
    let bestD = 100; // within 10 px
    for (const g of points) {
      const px = sx(g.periodMin);
      const dx = (px - mx) ** 2;
      if (dx > bestD) continue;
      const d = Math.min(dx + (sy(g.apogeeKm) - my) ** 2, dx + (sy(g.perigeeKm) - my) ** 2);
      if (d < bestD) {
        bestD = d;
        best = g;
      }
    }
    setHover(best ? { pt: best, x: sx(best.periodMin) } : null);
  };

  const hoverLive = hover ? points.find((g) => g.id === hover.pt.id) ?? null : null;
  const offChart = points.filter(
    (g) => g.periodMin < domain.xMin || g.periodMin > domain.xMax || g.apogeeKm > domain.yMax || g.perigeeKm < domain.yMin
  ).length;
  const hoverIdx = hoverLive ? hoverLive.id - FRAGMENT_ID_BASE : -1;

  return (
    <div className="chart-wrap" ref={wrapRef}>
      <canvas
        ref={canvasRef}
        style={{ width, height: H, display: "block" }}
        role="img"
        aria-label={`Gabbard diagram: apogee and perigee of the ${points.length} fragments in orbit against orbital period`}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      />
      {hoverLive && (
        <div className="chart-tip" style={{ left: Math.min(Math.max(sx(hoverLive.periodMin), 80), width - 80), top: 0 }}>
          <span className="strong">{fragmentName(breakup.event, hoverLive.id)}</span>
          <span className="muted"> · {model.sizeCm[hoverIdx].toFixed(0)} cm</span>
          <br />
          <span className="mono">
            {hoverLive.periodMin.toFixed(1)} min · {Math.round(hoverLive.apogeeKm)} × {Math.round(hoverLive.perigeeKm)} km
          </span>
        </div>
      )}
      {offChart > 0 && (
        <div className="meta-line chart-foot">
          <span>{offChart.toLocaleString()} more past the edges: kicked hardest, or already dipping into the atmosphere</span>
        </div>
      )}
    </div>
  );
};

interface BreakupTabProps {
  breakup: OrbitalBreakup | null;
  model: CloudModel | null;
  loading: boolean;
  error: string | null;
  onRun: (event: BreakupEventKey, altKm: number) => void;
  onClear: () => void;
  timeP: number;
  onScrub: (p: number) => void;
  playing: boolean;
  onTogglePlay: () => void;
  selectedId: number | undefined;
  onPlan: (id: number) => void;
}

export const BreakupTab: React.FC<BreakupTabProps> = ({
  breakup,
  model,
  loading,
  error,
  onRun,
  onClear,
  timeP,
  onScrub,
  playing,
  onTogglePlay,
  selectedId,
  onPlan,
}) => {
  const [eventKey, setEventKey] = useState<BreakupEventKey>(breakup?.event ?? "asat");
  const [altKm, setAltKm] = useState<number>(breakup?.alt_km ?? 480);

  // Once a cloud is up, changing the event or altitude re-runs it
  useEffect(() => {
    if (!breakup || (breakup.event === eventKey && breakup.alt_km === altKm)) return;
    const timer = window.setTimeout(() => onRun(eventKey, altKm), 350);
    return () => window.clearTimeout(timer);
  }, [eventKey, altKm, breakup, onRun]);

  const tHours = sliderToHours(timeP);
  const inOrbit = model ? inOrbitAt(model, tHours) : 0;
  const clock = breakup ? new Date(Date.parse(breakup.epoch_utc) + tHours * 3600000).toISOString() : null;

  const reentryRow = (r: BreakupReentry) => (
    <button
      key={r.id}
      className={`watch-item ${r.id === selectedId ? "on" : ""}`}
      disabled={!r.plannable}
      onClick={() => onPlan(r.id)}
      title={
        r.plannable
          ? `Plan the airspace under ${r.name} as it comes down`
          : "It comes down beyond the 70° latitude the planner handles"
      }
    >
      <span className="row-between">
        <span className="strong">{r.name}</span>
        <span className="mono">+{fmtAfter(r.hours_after_breakup)}</span>
      </span>
      <span className="muted">
        {r.size_cm.toFixed(0)} cm · {fmtUtc(r.reentry_utc)} ± {fmtAfter(r.window_half_h)}
      </span>
      <span className={r.plannable ? "muted" : "warn-text"}>
        Comes down near {fmtLatLon(r.nominal_lat, r.nominal_lon)}
        {r.plannable ? "" : ": past the 70° the planner handles"}
      </span>
    </button>
  );

  return (
    <>
      <section className="panel-section">
        <div className="section-label">
          <span>Breakup in orbit</span>
          {loading && <RefreshCw size={11} className="spin muted" />}
        </div>
        <div className="segmented full">
          {EVENT_OPTIONS.map((opt) => (
            <button
              key={opt.key}
              className={`seg ${eventKey === opt.key ? "on" : ""}`}
              title={opt.title}
              onClick={() => {
                setEventKey(opt.key);
                setAltKm(opt.alt);
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <label className="slider-row">
          <span className="slider-label">
            <span>Altitude</span>
            <span className="mono">{altKm} km</span>
          </span>
          <input
            type="range"
            min={300}
            max={1000}
            step={10}
            value={altKm}
            onChange={(e) => setAltKm(parseFloat(e.target.value))}
          />
        </label>
        {!breakup ? (
          <button className="btn-action primary" onClick={() => onRun(eventKey, altKm)} disabled={loading}>
            {loading ? "Breaking up…" : "Run breakup"}
          </button>
        ) : (
          <p className="note">{breakup.description}.</p>
        )}
        {error && <p className="note warn">{error}</p>}
      </section>

      {breakup && model && (
        <>
          <section className="panel-section">
            <div className="section-label">
              <span>Cloud</span>
              <button className="link" onClick={onClear}>
                Clear
              </button>
            </div>
            <div className="row-between breakup-time">
              <span className="row-gap">
                <button
                  className="icon-btn small"
                  onClick={onTogglePlay}
                  title={playing ? "Pause" : "Play a year in 25 seconds"}
                  aria-label={playing ? "Pause" : "Play"}
                >
                  {playing ? <Pause size={13} /> : <Play size={13} />}
                </button>
                <button
                  className="icon-btn small"
                  onClick={() => onScrub(0)}
                  title="Back to the breakup"
                  aria-label="Back to the breakup"
                >
                  <RotateCcw size={12} />
                </button>
                <span className="mono strong nowrap">{fmtSinceBreakup(tHours)}</span>
              </span>
              <span className="muted mono nowrap">{clock ? fmtUtc(clock) : ""}</span>
            </div>
            <input
              type="range"
              className="breakup-scrubber"
              min={0}
              max={1}
              step={0.001}
              value={timeP}
              onChange={(e) => onScrub(parseFloat(e.target.value))}
              aria-label="Time since the breakup (log scale)"
            />
            <div className="kv-grid">
              <span className="muted">In orbit</span>
              <span className="mono strong">
                {inOrbit.toLocaleString()} <span className="muted">of {breakup.fragment_count.toLocaleString()}</span>
              </span>
              <span className="muted">Down</span>
              <span className="mono">{(breakup.fragment_count - inOrbit).toLocaleString()}</span>
              <span className="muted">Kick</span>
              <span className="mono">
                {Math.round(breakup.median_dv_ms)} m/s <span className="muted">median, 1 in 10 over {Math.round(breakup.p90_dv_ms)}</span>
              </span>
            </div>
            <div className="section-label chart-label">
              <span>Fragments in orbit</span>
              <span className="muted">click to jump</span>
            </div>
            <InOrbitChart breakup={breakup} model={model} p={timeP} onScrub={onScrub} />
            <div className="section-label chart-label">
              <span>Gabbard diagram</span>
            </div>
            <div className="chart-legend">
              <span className="legend-item">
                <span className="legend-dot" style={{ background: APOGEE_COLOR }} />
                Apogee
              </span>
              <span className="legend-item">
                <span className="legend-dot" style={{ background: PERIGEE_COLOR }} />
                Perigee
              </span>
              <span className="muted chart-units">km by period, min</span>
            </div>
            <GabbardChart breakup={breakup} model={model} tHours={tHours} />
          </section>

          <section className="panel-section">
            <div className="section-label">
              <span>First to come down</span>
            </div>
            <div className="meta-line">
              <span>
                {breakup.down_within_day.toLocaleString()} down in a day,{" "}
                {breakup.down_within_month.toLocaleString()} in a month, {breakup.down_within_year.toLocaleString()} in a year
              </span>
            </div>
            <div className="watch-list">{breakup.first_reentries.map(reentryRow)}</div>
            <p className="note">
              Pick one to plan the airspace under it as it comes down. Fragments of 10 cm and up from NASA's
              standard breakup model (count, area-to-mass and velocity kick by size). Each orbit drifts under
              the Earth's oblateness and decays by drag on its own area-to-mass ratio; down when perigee
              reaches 120 km.
            </p>
          </section>
        </>
      )}
    </>
  );
};
