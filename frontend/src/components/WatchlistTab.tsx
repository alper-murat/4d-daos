import React from "react";
import type { WatchlistEntry, WatchlistResponse } from "../types";

interface WatchlistTabProps {
  watchlist: WatchlistResponse | null;
  error: string | null;
  selectedNorad: number | undefined;
  onPlan: (noradId: number) => void;
}

const KIND_LABEL: Record<WatchlistEntry["kind"], string> = {
  satellite: "Satellite",
  unidentified: "Unidentified object",
  rocket_body: "Rocket body",
  debris: "Debris",
};

/** "18 h" under two days, "5.4 d" beyond */
export const fmtSpan = (hours: number): string => {
  const h = Math.abs(hours);
  return h < 48 ? `${Math.max(1, Math.round(h))} h` : `${(h / 24).toFixed(1)} d`;
};

/** "17 Dec 16:37 UTC" */
export const fmtUtc = (iso: string): string => {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${day} ${time} UTC`;
};

export const fmtLatLon = (lat: number, lon: number): string =>
  `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`;

const sourceLine = (w: WatchlistResponse): string => {
  const when = w.fetched_utc ? fmtUtc(w.fetched_utc) : "unknown";
  if (w.source === "satnogs-live") return `Live · fetched ${when}`;
  if (w.source === "satnogs-cached") return `Cached · fetched ${when}`;
  if (w.source === "bundled-snapshot") return `Offline snapshot · ${when}`;
  return "No element feed";
};

const whenLine = (e: WatchlistEntry): string => {
  if (e.status === "likely_down") {
    return `Probably down: window closed ${fmtSpan(e.hours_to_reentry + e.window_half_h)} ago`;
  }
  if (e.status === "in_window") return `In its window now · nominal ${fmtUtc(e.reentry_utc)}`;
  return `${fmtUtc(e.reentry_utc)} ± ${fmtSpan(e.window_half_h)}`;
};

export const WatchlistTab: React.FC<WatchlistTabProps> = ({ watchlist, error, selectedNorad, onPlan }) => {
  if (error && !watchlist) {
    return (
      <section className="panel-section">
        <p className="note warn">{error}</p>
      </section>
    );
  }
  if (!watchlist) {
    return (
      <section className="panel-section">
        <p className="note">Screening tracked objects for decaying orbits…</p>
      </section>
    );
  }
  const upcoming = watchlist.entries.filter((e) => e.status !== "likely_down");
  const down = watchlist.entries.filter((e) => e.status === "likely_down");

  const row = (e: WatchlistEntry) => {
    const selected = e.norad_id === selectedNorad;
    const canPlan = e.plannable && e.status !== "likely_down";
    return (
      <button
        key={e.norad_id}
        className={`watch-item ${selected ? "on" : ""}`}
        disabled={!canPlan}
        onClick={() => onPlan(e.norad_id)}
        title={
          canPlan
            ? `Plan the airspace for ${e.name}'s final pass at its nominal reentry time`
            : e.status === "likely_down"
            ? "Its reentry window has closed"
            : "Its nominal final pass is beyond the 70° latitude the planner handles"
        }
      >
        <span className="row-between">
          <span className="strong">{e.name}</span>
          <span className={`mono ${e.status === "upcoming" ? "" : "muted"}`}>
            {e.status === "likely_down" ? "down" : e.hours_to_reentry <= 0 ? "now" : `in ${fmtSpan(e.hours_to_reentry)}`}
          </span>
        </span>
        <span className="muted">
          {KIND_LABEL[e.kind]} · {Math.round(e.perigee_km)} km · falling {e.decay_km_per_day.toFixed(1)} km/day
        </span>
        <span className="muted">{whenLine(e)}</span>
        {e.status !== "likely_down" && (
          <span className={e.plannable ? "muted" : "warn-text"}>
            Nominal final pass {fmtLatLon(e.nominal_lat, e.nominal_lon)}
            {e.plannable ? "" : ": past the 70° the planner handles"}
          </span>
        )}
      </button>
    );
  };

  return (
    <section className="panel-section">
      <div className="section-label">
        <span>Coming down</span>
        <span className="muted mono">{upcoming.length} in 30 days</span>
      </div>
      <div className="meta-line">
        <span>
          {sourceLine(watchlist)} · {watchlist.screened_count.toLocaleString()} objects screened
        </span>
      </div>
      <div className="watch-list">{upcoming.map(row)}</div>
      {down.length > 0 && (
        <>
          <div className="section-label watch-subhead">
            <span>Probably already down</span>
            <span className="muted mono">{down.length}</span>
          </div>
          <div className="watch-list">{down.map(row)}</div>
        </>
      )}
      <p className="note">
        Pick one to plan its final pass. Reentry is estimated from each object's observed decay rate,
        followed down through a standard atmosphere to 80 km; the window is ±20% of the time left, the
        usual rule of thumb. Elements: SatNOGS, from Space-Track. SatNOGS follows satellites; rocket
        bodies and debris fragments need Space-Track's full catalog.
      </p>
    </section>
  );
};
