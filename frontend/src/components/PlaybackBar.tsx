import React from "react";
import { Pause, Play, RotateCcw } from "lucide-react";
import type { SimulationResponse } from "../types";

interface PlaybackBarProps {
  currentTimeMin: number;
  isPlaying: boolean;
  speed: number;
  sim: SimulationResponse | null;
  onTogglePlay: () => void;
  onReset: () => void;
  onSeek: (tMin: number) => void;
  onChangeSpeed: (spd: number) => void;
}

export const PlaybackBar: React.FC<PlaybackBarProps> = ({
  currentTimeMin,
  isPlaying,
  speed,
  sim,
  onTogglePlay,
  onReset,
  onSeek,
  onChangeSpeed,
}) => {
  const snappedMin = Math.max(0, Math.min(60, Math.round(currentTimeMin / 2) * 2));
  const activeSlices = (sim?.hazard_slices ?? []).filter((s) => s.time_min === snappedMin);
  const currentAreaKm2 = activeSlices.reduce((acc, s) => acc + s.area_km2, 0);
  const currentFrags =
    sim?.debris_frames.find((f) => f.time_min === snappedMin)?.points.length ?? 0;

  const mins = Math.floor(currentTimeMin);
  const secs = Math.floor((currentTimeMin - mins) * 60);

  // Deduplicate milestone labels by reopen minute so chips never collide
  const milestones: { min: number; label: string; isOpen: boolean }[] = [
    { min: 0, label: "T+00", isOpen: currentTimeMin >= 0 },
  ];
  const usedMinutes = new Set<number>([0]);
  for (const band of sim?.band_reopen_schedule ?? []) {
    if (band.first_active_min !== null && band.reopen_min > 0 && band.reopen_min < 60) {
      const m = band.reopen_min;
      if (usedMinutes.has(m)) continue;
      usedMinutes.add(m);
      const shortName = band.band_label.split("–")[0];
      milestones.push({
        min: m,
        label: `${shortName} ${m}m`,
        isOpen: currentTimeMin >= m,
      });
    }
  }

  return (
    <div className="playback-bar glass-panel">
      <button className="play-btn" onClick={onTogglePlay} title="Play / Pause (Key: Space)">
        {isPlaying ? <Pause size={15} /> : <Play size={15} />}
      </button>
      <button className="play-btn" onClick={onReset} title="Reset to T+00:00">
        <RotateCcw size={14} />
      </button>

      <div style={{ minWidth: 84 }}>
        <div style={{ fontSize: 9, color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.06em" }}>
          Incident Clock
        </div>
        <div className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: "var(--text-primary)" }}>
          T+{String(mins).padStart(2, "0")}:{String(secs).padStart(2, "0")}
        </div>
      </div>

      {/* Annotated Milestone Scrubber */}
      <div className="timeline-wrap">
        <div className="timeline-track-row">
          <input
            type="range"
            min={0}
            max={60}
            step={0.2}
            value={currentTimeMin}
            onChange={(e) => onSeek(parseFloat(e.target.value))}
            style={{ width: "100%" }}
          />
        </div>
        <div className="timeline-milestones">
          {milestones.map((ms) => {
            const pct = Math.max(4, Math.min(94, (ms.min / 60) * 100));
            return (
              <button
                key={ms.label}
                className={`timeline-milestone ${ms.isOpen ? "open" : "closed"}`}
                style={{ left: `${pct}%` }}
                onClick={() => onSeek(ms.min)}
                title={`Jump to T+${ms.min} min`}
              >
                {ms.label}
              </button>
            );
          })}
        </div>
      </div>

      <div style={{ display: "flex", gap: 4 }}>
        {[1, 3, 6].map((s) => (
          <button
            key={s}
            className={`speed-pill ${speed === s ? "active" : ""}`}
            onClick={() => onChangeSpeed(s)}
          >
            {s}×
          </button>
        ))}
      </div>

      <div
        className="cmd-hide-sm"
        style={{
          display: "flex",
          gap: 14,
          paddingLeft: 12,
          borderLeft: "1px solid var(--border-subtle)",
          fontSize: 10.5,
        }}
      >
        <div>
          <div style={{ fontSize: 9, color: "var(--text-muted)", letterSpacing: "0.06em" }}>4D AREA</div>
          <div className="mono" style={{ fontWeight: 600, color: "var(--text-primary)" }}>
            {Math.round(currentAreaKm2).toLocaleString()} km²
          </div>
        </div>
        <div>
          <div style={{ fontSize: 9, color: "var(--text-muted)", letterSpacing: "0.06em" }}>STATIC BOX</div>
          <div className="mono" style={{ fontWeight: 600, color: "var(--text-secondary)" }}>
            {sim ? `${Math.round(sim.economics.static_area_km2).toLocaleString()} km²` : "--"}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 9, color: "var(--text-muted)", letterSpacing: "0.06em" }}>PLUME</div>
          <div className="mono" style={{ fontWeight: 600, color: "var(--text-secondary)" }}>
            {currentFrags} pts
          </div>
        </div>
      </div>
    </div>
  );
};
