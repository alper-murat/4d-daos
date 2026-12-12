import React, { useMemo } from "react";
import { Layers, X } from "lucide-react";
import type { SimulationResponse } from "../types";
import { bandHex } from "../bandColors";

interface VerticalProfilePanelProps {
  sim: SimulationResponse | null;
  currentTimeMin: number;
  selectedCallsign: string | null;
  onClose: () => void;
}

const BANDS = [
  { id: "FL360_450", label: "FL360–450", lo: 10973, hi: 13716, color: bandHex("FL360_450") },
  { id: "FL280_360", label: "FL280–360", lo: 8534, hi: 10973, color: bandHex("FL280_360") },
  { id: "FL180_280", label: "FL180–280", lo: 5486, hi: 8534, color: bandHex("FL180_280") },
  { id: "SFC_180", label: "SFC–FL180", lo: 0, hi: 5486, color: bandHex("SFC_180") },
];

export const VerticalProfilePanel: React.FC<VerticalProfilePanelProps> = ({
  sim,
  currentTimeMin,
  selectedCallsign,
  onClose,
}) => {
  const snappedMin = Math.max(0, Math.min(60, Math.floor(currentTimeMin / 2) * 2));

  const projected = useMemo(() => {
    if (!sim) return null;
    const lat0 = sim.scenario.breakup_lat;
    const lon0 = sim.scenario.breakup_lon;
    const cosLat = Math.cos((lat0 * Math.PI) / 180);
    const kmPerDegLat = (Math.PI / 180) * 6371;
    const kmPerDegLon = kmPerDegLat * cosLat;
    const hRad = (sim.scenario.heading_deg * Math.PI) / 180;
    const ux = Math.sin(hRad);
    const uy = Math.cos(hRad);

    const project = (lon: number, lat: number) => {
      const dx = (lon - lon0) * kmPerDegLon;
      const dy = (lat - lat0) * kmPerDegLat;
      const downrange = dx * ux + dy * uy;
      const cross = -dx * uy + dy * ux;
      return { downrange, cross };
    };

    const activeSlices = sim.hazard_slices.filter((s) => s.time_min === snappedMin);
    // A band can close several stretches of track at once: one span per piece
    const bandIntervals = BANDS.map((b) => {
      const spans = activeSlices
        .filter((s) => s.band_id === b.id && s.polygon_lonlat.length > 0)
        .map((sl) => {
          const drs = sl.polygon_lonlat.map(([lo, la]) => project(lo, la).downrange);
          return { dMin: Math.min(...drs), dMax: Math.max(...drs) };
        });
      return { ...b, active: spans.length > 0, spans };
    });

    const frame =
      sim.debris_frames.find((f) => f.time_min === snappedMin) ?? sim.debris_frames[0];
    const particles = (frame?.points ?? [])
      .map(([lon, lat, altM, cls]) => {
        const { downrange } = project(lon, lat);
        return { downrange, altM, cls };
      })
      .filter((p) => p.altM <= 26000);

    // Aircraft near the corridor (cross-track <= 180 km)
    const aircraft = sim.flights
      .map((f) => {
        const path = f.daos_path_4d;
        if (path.length === 0) return null;
        if (currentTimeMin < path[0][3] || currentTimeMin > path[path.length - 1][3]) return null;
        let lon = path[0][0];
        let lat = path[0][1];
        let altM = path[0][2];
        for (let i = 0; i < path.length - 1; i++) {
          const a = path[i];
          const b = path[i + 1];
          if (currentTimeMin >= a[3] && currentTimeMin <= b[3]) {
            const alpha = (currentTimeMin - a[3]) / Math.max(1e-6, b[3] - a[3]);
            lon = a[0] + alpha * (b[0] - a[0]);
            lat = a[1] + alpha * (b[1] - a[1]);
            altM = a[2] + alpha * (b[2] - a[2]);
            break;
          }
        }
        const { downrange, cross } = project(lon, lat);
        if (Math.abs(cross) > 180) return null;
        return {
          callsign: f.callsign,
          status: f.daos_status,
          downrange,
          altM,
        };
      })
      .filter((x): x is { callsign: string; status: "CLEAR" | "REROUTED" | "HELD"; downrange: number; altM: number } => x !== null);

    return { bandIntervals, particles, aircraft };
  }, [sim, snappedMin, currentTimeMin]);

  const axis = useMemo(() => {
    if (!sim) return null;
    const lat0 = sim.scenario.breakup_lat;
    const lon0 = sim.scenario.breakup_lon;
    const kmPerDegLat = (Math.PI / 180) * 6371;
    const kmPerDegLon = kmPerDegLat * Math.cos((lat0 * Math.PI) / 180);
    const hRad = (sim.scenario.heading_deg * Math.PI) / 180;
    const ux = Math.sin(hRad);
    const uy = Math.cos(hRad);
    const project = (lon: number, lat: number) => ({
      downrange: (lon - lon0) * kmPerDegLon * ux + (lat - lat0) * kmPerDegLat * uy,
    });
    // The downrange axis spans what this run closes and where its debris falls over the whole
    // hour (not one frame), so it holds still during playback and fits every scenario's corridor
    let lo = Infinity;
    let hi = -Infinity;
    for (const sl of sim.hazard_slices) {
      for (const [lon, lat] of sl.polygon_lonlat) {
        const d = project(lon, lat).downrange;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
      }
    }
    for (const f of sim.debris_frames) {
      for (const [lon, lat, altM] of f.points) {
        if (altM > 26000) continue;
        const d = project(lon, lat).downrange;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      lo = -80;
      hi = 520;
    }
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
    const pad = Math.max(20, (hi - lo) * 0.06);
    const rawStep = (hi - lo + 2 * pad) / 4;
    const step = [25, 50, 100, 150, 200, 250, 500, 1000, 2000].find((s) => s >= rawStep) ?? 5000;
    // The ends hug the data; the ticks fall on round steps inside them
    return { minKm: lo - pad, maxKm: hi + pad, step };
  }, [sim]);

  if (!sim || !projected || !axis) return null;

  const w = 520;
  const h = 152;
  const padL = 64;
  const padR = 14;
  const padT = 10;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const { minKm, maxKm, step } = axis;
  const maxAlt = 15500;
  const ticks: number[] = [];
  // Keep the end labels clear of the plot's edges
  for (let km = Math.ceil(minKm / step) * step; km <= maxKm - step * 0.25; km += step) {
    if (km >= minKm + step * 0.25) ticks.push(km);
  }

  const toX = (km: number) =>
    padL + ((Math.max(minKm, Math.min(maxKm, km)) - minKm) / (maxKm - minKm)) * plotW;
  const toY = (altM: number) =>
    padT + (1 - Math.max(0, Math.min(maxAlt, altM)) / maxAlt) * plotH;

  return (
    <div className="vertical-radar-drawer glass-panel">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 6,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, color: "#7dd3fc" }}>
          <Layers size={13} />
          <span>Vertical profile · altitude vs downrange (km)</span>
        </div>
        <button className="rail-collapse-btn" onClick={onClose} title="Close">
          <X size={13} />
        </button>
      </div>

      <svg width="100%" viewBox={`0 0 ${w} ${h}`} style={{ display: "block" }}>
        {/* FL Band horizontal lanes */}
        {projected.bandIntervals.map((b) => {
          const yTop = toY(b.hi);
          const yBot = toY(b.lo);
          const laneH = Math.max(2, yBot - yTop);
          return (
            <g key={b.id}>
              <rect
                x={padL}
                y={yTop}
                width={plotW}
                height={laneH}
                fill={b.active ? "rgba(15, 23, 42, 0.45)" : "rgba(16, 185, 129, 0.08)"}
                stroke="rgba(148, 163, 184, 0.14)"
                strokeWidth={0.6}
              />
              {b.spans.map(({ dMin, dMax }) => {
                const x1 = toX(dMin);
                const x2 = toX(dMax);
                return (
                  x2 > x1 && (
                    <rect
                      key={dMin}
                      x={x1}
                      y={yTop + 1}
                      width={Math.max(4, x2 - x1)}
                      height={Math.max(2, laneH - 2)}
                      rx={3}
                      fill={b.color}
                      fillOpacity={0.28}
                      stroke={b.color}
                      strokeOpacity={0.8}
                      strokeWidth={1}
                    />
                  )
                );
              })}
              <text
                x={padL - 5}
                y={yTop + laneH / 2 + 3}
                textAnchor="end"
                fill={b.active ? b.color : "#6ee7b7"}
                fontSize="9.5"
                fontFamily="var(--font-mono)"
              >
                {b.label}
              </text>
            </g>
          );
        })}

        {/* Downrange axis labels */}
        {ticks.map((km) => {
          const x = toX(km);
          return (
            <g key={km}>
              <line
                x1={x}
                y1={padT}
                x2={x}
                y2={h - padB}
                stroke="rgba(148, 163, 184, 0.14)"
                strokeDasharray="2 2"
              />
              <text
                x={x}
                y={h - 6}
                textAnchor="middle"
                fill="#64748b"
                fontSize="9.5"
                fontFamily="var(--font-mono)"
              >
                {km > 0 ? `+${km}` : km < 0 ? `\u2212${-km}` : "0"} km
              </text>
            </g>
          );
        })}

        {/* Debris plume dots */}
        {projected.particles.map((p, idx) => (
          <circle
            key={idx}
            cx={toX(p.downrange)}
            cy={toY(p.altM)}
            r={p.cls === 0 ? 2.1 : 1.5}
            fill={p.cls === 0 ? "#ffffff" : p.cls === 1 ? "#38bdf8" : "#fbbf24"}
            fillOpacity={0.85}
          />
        ))}

        {/* Nearby aircraft in vertical slice */}
        {projected.aircraft.map((ac) => {
          const isSel = selectedCallsign === ac.callsign;
          const color = isSel
            ? "#38bdf8"
            : ac.status === "REROUTED"
            ? "#fbbf24"
            : ac.status === "HELD"
            ? "#f43f5e"
            : "#10b981";
          const cx = toX(ac.downrange);
          const cy = toY(ac.altM);
          return (
            <g key={ac.callsign}>
              <polygon
                points={`${cx},${cy - 4} ${cx + 4.5},${cy + 3} ${cx - 4.5},${cy + 3}`}
                fill={color}
                stroke="#060913"
                strokeWidth={0.7}
              />
              {isSel && (
                <text
                  x={cx + 6}
                  y={cy + 3}
                  fill="#7dd3fc"
                  fontSize="9.5"
                  fontFamily="var(--font-mono)"
                >
                  {ac.callsign}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
};
