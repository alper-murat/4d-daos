import React from "react";
import { PanelRightClose } from "lucide-react";
import type { ConjunctionsResponse } from "../types";
import { fmtOdds } from "./ConjunctionsTab";
import { fmtUtc } from "./WatchlistTab";

interface SpaceResultsPanelProps {
  spaceStats: { count: number; source: string };
  conjunctions: ConjunctionsResponse | null;
  conjunctionsLoading: boolean;
  /** The globe's clock, in ms UTC: what the orbits and the night side are drawn at */
  clockMs: number;
  onOpenConjunctions: (id: string | null) => void;
  onBackToAirspace: () => void;
  onCollapse: () => void;
}

const fmtMissKm = (km: number) => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`);

/** The right rail in the space view: what is on the globe, instead of the airspace results it hides. */
export const SpaceResultsPanel: React.FC<SpaceResultsPanelProps> = ({
  spaceStats,
  conjunctions,
  conjunctionsLoading,
  clockMs,
  onOpenConjunctions,
  onBackToAirspace,
  onCollapse,
}) => {
  const top = conjunctions?.conjunctions[0] ?? null;
  const acting = conjunctions?.conjunctions.filter((c) => c.status === "act").length ?? 0;

  return (
    <aside className="right-rail glass-panel">
      <header className="panel-header">
        <span className="panel-title">Space view</span>
        <button className="icon-btn small" onClick={onCollapse} title="Hide panel" aria-label="Hide panel">
          <PanelRightClose size={14} />
        </button>
      </header>

      <section className="panel-section">
        <div className="headline">{spaceStats.count}</div>
        <div className="headline-sub">tracked objects on the globe · {spaceStats.source}</div>
        <p className="muted" style={{ margin: "8px 0 0" }}>
          Orbits and night side at{" "}
          <span className="mono" style={{ color: "var(--text-primary)" }}>
            {fmtUtc(new Date(clockMs).toISOString())}
          </span>
          . The playback clock moves them.
        </p>
      </section>

      <section className="panel-section">
        <div className="section-label">
          <span>Close approaches</span>
        </div>
        {conjunctionsLoading ? (
          <p className="muted" style={{ margin: "6px 0 0" }}>Screening tracked objects for close approaches…</p>
        ) : conjunctions ? (
          <>
            <ul className="facts">
              <li>
                <strong className="mono">{conjunctions.encounter_count}</strong> within{" "}
                {conjunctions.report_km} km in the next {conjunctions.window_hours} h
                {acting > 0 && (
                  <>
                    , <strong className="mono" style={{ color: "#fca5a5" }}>{acting}</strong> {acting === 1 ? "needs" : "need"} a burn
                  </>
                )}
              </li>
              {top && (
                <li>
                  Most likely: {top.primary.name} x {top.secondary.name},{" "}
                  <span className="mono">
                    {fmtMissKm(top.miss_km)}, {fmtOdds(top.pc)}
                  </span>
                </li>
              )}
            </ul>
            <button className="btn-action" style={{ width: "100%", marginTop: 8 }} onClick={() => onOpenConjunctions(top?.id ?? null)}>
              {top ? "Show it and plan a burn" : "Open conjunctions"}
            </button>
          </>
        ) : (
          <button className="btn-action" style={{ width: "100%", marginTop: 8 }} onClick={() => onOpenConjunctions(null)}>
            Screen close approaches
          </button>
        )}
      </section>

      <section className="panel-section">
        <p className="muted" style={{ margin: "6px 0 0" }}>The airspace plan and its results are hidden in the space view.</p>
        <button className="btn-action" style={{ width: "100%", marginTop: 8 }} onClick={onBackToAirspace}>
          Back to airspace results
        </button>
      </section>
    </aside>
  );
};
