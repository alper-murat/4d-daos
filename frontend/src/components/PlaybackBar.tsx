import React from "react";
import { Pause, Play, RotateCcw } from "lucide-react";
import type { SimulationResponse } from "../types";
import { closedShareAt, snapToSlot } from "../closure";
import { fmtCountdown } from "../utils/ascentFx";

interface PlaybackBarProps {
  currentTimeMin: number;
  isPlaying: boolean;
  speed: number;
  sim: SimulationResponse | null;
  onTogglePlay: () => void;
  onReset: () => void;
  onSeek: (tMin: number) => void;
  onChangeSpeed: (spd: number) => void;
  /** While the climb to the breakup plays: seconds to the breakup (negative) */
  countdownSec?: number | null;
  /** In the space view: the globe's clock (ms UTC), shown instead of the airspace one */
  spaceClockMs?: number | null;
}

const fmtClockUtc = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });

export const PlaybackBar: React.FC<PlaybackBarProps> = ({
  currentTimeMin,
  isPlaying,
  speed,
  sim,
  onTogglePlay,
  onReset,
  onSeek,
  onChangeSpeed,
  countdownSec = null,
  spaceClockMs = null,
}) => {
  const snappedMin = snapToSlot(currentTimeMin);
  // Before the breakup (the climb replay) nothing is closed and no debris is falling yet
  const climbing = countdownSec !== null;
  const closedNowPct = sim && !climbing ? Math.round(closedShareAt(sim, snappedMin) * 100) : null;
  const currentFrags = climbing
    ? "--"
    : String(sim?.debris_frames.find((f) => f.time_min === snappedMin)?.points.length ?? 0);

  const mins = Math.floor(currentTimeMin);
  const secs = Math.floor((currentTimeMin - mins) * 60);

  const milestones: { min: number; label: string; isOpen: boolean }[] = [
    { min: 0, label: "T+00", isOpen: currentTimeMin >= 0 },
  ];
  // A chip is ~9 timeline-minutes wide: skip reopenings closer than that to the last chip
  // (they still show in the band closures chart)
  const MIN_CHIP_GAP_MIN = 9;
  const reopenings = (sim?.band_reopen_schedule ?? [])
    .filter((b) => b.first_active_min !== null && b.reopen_min > 0 && b.reopen_min < 60)
    .sort((a, b) => a.reopen_min - b.reopen_min);
  for (const band of reopenings) {
    const m = band.reopen_min;
    if (m - milestones[milestones.length - 1].min < MIN_CHIP_GAP_MIN) continue;
    const shortName = band.band_label.split("–")[0];
    milestones.push({
      min: m,
      label: `${shortName} ${m}m`,
      isOpen: currentTimeMin >= m,
    });
  }
  // With a reentry window, T+0 is the earliest possible breakup, not the breakup itself
  const hasWindow = (sim?.reentry_window?.half_width_min ?? 0) > 0;
  const replanAt = sim?.reentry_window?.replan_min ?? null;

  return (
    <div className="playback-bar glass-panel">
      <button className="play-btn" onClick={onTogglePlay} title="Play / pause (Space)">
        {isPlaying ? <Pause size={15} /> : <Play size={15} />}
      </button>
      <button className="play-btn" onClick={onReset} title="Back to T+0">
        <RotateCcw size={14} />
      </button>

      <div style={{ minWidth: 84 }}>
        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
          {spaceClockMs !== null
            ? "Orbit clock"
            : countdownSec !== null
            ? "Climb to breakup"
            : hasWindow
            ? "Since window opens"
            : "Since breakup"}
        </div>
        {spaceClockMs !== null ? (
          <div className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: "#7dd3fc" }} title="Where the orbits and the night side are drawn">
            {fmtClockUtc(spaceClockMs)} UTC
          </div>
        ) : countdownSec !== null ? (
          <div className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: "#fdba74" }}>
            {fmtCountdown(countdownSec)}
          </div>
        ) : (
          <div className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: "var(--text-primary)" }}>
            T+{String(mins).padStart(2, "0")}:{String(secs).padStart(2, "0")}
          </div>
        )}
      </div>

      {/* Annotated Milestone Scrubber */}
      <div className="timeline-wrap">
        <div className="timeline-track-row">
          {replanAt !== null && (
            <button
              className="timeline-replan"
              style={{ left: `${(replanAt / 60) * 100}%` }}
              onClick={() => onSeek(replanAt)}
              title={`Breakup seen at T+${sim?.reentry_window?.observed_breakup_min} min: closures re-issued from T+${replanAt}`}
              aria-label={`Jump to the re-plan at T+${replanAt} min`}
            />
          )}
          <input
            type="range"
            aria-label="Minutes since breakup"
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

      {spaceClockMs === null && (
      <div
        className="cmd-hide-sm"
        style={{
          display: "flex",
          gap: 14,
          paddingLeft: 12,
          borderLeft: "1px solid var(--border-subtle)",
          fontSize: 11.5,
        }}
      >
        <div title="Airspace the 4D plan closes in this 2-minute slot, every flight-level band added up, as a share of the static closure (surface to FL450, all hour).">
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Closed now</div>
          <div className="mono" style={{ fontWeight: 600, color: "var(--text-primary)" }}>
            {closedNowPct === null ? "--" : `${closedNowPct}%`}
            <span style={{ fontWeight: 400, color: "var(--text-muted)" }}> of static</span>
          </div>
        </div>
        <div>
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Static closure</div>
          <div className="mono" style={{ fontWeight: 600, color: "var(--text-secondary)" }}>
            {sim && !climbing ? `${Math.round(sim.economics.static_area_km2).toLocaleString()} km²` : "--"}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 11, color: "var(--text-muted)" }} title="Fragments drawn on the map now: a sample of the simulated debris">Drawn fragments</div>
          <div className="mono" style={{ fontWeight: 600, color: "var(--text-secondary)" }}>
            {currentFrags}
          </div>
        </div>
      </div>
      )}
    </div>
  );
};
