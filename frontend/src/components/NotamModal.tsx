import React, { useMemo, useState } from "react";
import { Check, Copy, Download, FileCode2, Printer, X } from "lucide-react";
import type { Conjunction, NotamResponse, SimulationResponse } from "../types";
import { fmtOdds } from "./ConjunctionsTab";

interface NotamModalProps {
  notam: NotamResponse | null;
  loading: boolean;
  sim: SimulationResponse | null;
  /** Most likely close approach in orbit, if the conjunction screening has run. */
  topConjunction?: Conjunction | null;
  authoritySummary?: string;
  /** Breakup altitude the plan was run with (the What-if value, not the scenario default). */
  breakupAltKm?: number;
  onClose: () => void;
}

type ModalTab = "notam" | "geojson" | "brief";

function buildExecutiveBriefMarkdown(
  sim: SimulationResponse | null,
  topConjunction?: Conjunction | null,
  authoritySummary?: string,
  breakupAltKm?: number
): string {
  if (!sim) return "No active simulation loaded.";
  const e = sim.economics;
  const m = sim.engine_metrics;
  const reopenLines = sim.band_reopen_schedule
    .map(
      (b) =>
        `- **${b.band_label}**: ${
          b.first_active_min === null
            ? "Never affected"
            : `Reopens at T+${b.reopen_min} min (peak ${b.peak_area_km2.toLocaleString()} km²)`
        }`
    )
    .join("\n");

  const spaceLine = topConjunction
    ? `${topConjunction.primary.name} x ${topConjunction.secondary.name}, ${
        topConjunction.miss_km < 1
          ? `${Math.round(topConjunction.miss_km * 1000)} m`
          : `${topConjunction.miss_km.toFixed(1)} km`
      } apart at ${Math.round(topConjunction.alt_km)} km on ${topConjunction.tca_utc.slice(0, 16).replace("T", " ")} UTC, ${fmtOdds(topConjunction.pc)}`
    : "Not screened (Space > Conjunctions screens the next 24 h)";

  return [
    `# 4D-DAOS incident summary`,
    ``,
    `**Scenario:** ${sim.scenario.name}  `,
    `**Affected FIRs:** ${sim.scenario.fir_codes}  `,
    `**Breakup Origin:** ${sim.scenario.breakup_lat.toFixed(2)}°, ${sim.scenario.breakup_lon.toFixed(2)}° @ ${breakupAltKm ?? sim.scenario.default_breakup_alt_km} km  `,
    `**Engine:** ${m.engine_used.toUpperCase()} (${m.compute_time_ms} ms compute · ${m.speedup_factor}× vs Monte Carlo · ${m.conformal_coverage_pct !== null ? `${m.conformal_coverage_pct}% held-out conformal coverage` : "reference Monte Carlo"})  `,
    `**Reopening:** ${authoritySummary ?? "Bands reopen automatically once their Pc is below the target"}  `,
    ``,
    `## 1. Operational impact`,
    `- **Airspace freed vs static closure:** ${e.volume_hours_saved_pct}% (${Math.round(e.volume_hours_daos).toLocaleString()} vs ${Math.round(e.volume_hours_static).toLocaleString()} km²·h static lock)`,
    `- **Flights kept moving:** ${e.flights_kept_operational} / ${e.static_blocked_flights} blocked by static NOTAM (${e.daos_rerouted_flights} dynamically rerouted, ${e.daos_held_flights} ground-held)`,
    `- **Estimated airline savings:** $${e.total_economic_savings_usd.toLocaleString()} USD`,
    `- **Delay avoided:** ${Math.round(e.delay_minutes_saved).toLocaleString()} min`,
    `- **Fuel and CO₂ avoided (est.):** ${Math.round(e.fuel_saved_kg).toLocaleString()} kg Jet-A · ${(e.co2_saved_kg / 1000).toFixed(1)} t CO₂`,
    ``,
    `## 2. Safety`,
    `- **Risk target (Pc per flight):** < ${m.risk_threshold_pc.toExponential(0)}`,
    `- **Highest computed flight Pc:** ${e.max_aircraft_risk_pc.toExponential(2)} (${e.risk_compliant ? "target met for every flight" : `${e.risk_violations} flight${e.risk_violations === 1 ? "" : "s"} above target, needs controller action`})`,
    `- **Most likely close approach in orbit (next 24 h):** ${spaceLine}`,
    ``,
    `## 3. Band reopening schedule`,
    reopenLines,
  ].join("\n");
}

export const NotamModal: React.FC<NotamModalProps> = ({
  notam,
  loading,
  sim,
  topConjunction,
  authoritySummary,
  breakupAltKm,
  onClose,
}) => {
  const [tab, setTab] = useState<ModalTab>("notam");
  const [copied, setCopied] = useState(false);

  const briefMarkdown = useMemo(
    () => buildExecutiveBriefMarkdown(sim, topConjunction, authoritySummary, breakupAltKm),
    [sim, topConjunction, authoritySummary, breakupAltKm]
  );

  const activeText = useMemo(() => {
    if (tab === "brief") return briefMarkdown;
    if (!notam) return "";
    if (tab === "geojson") return JSON.stringify(notam.aixm_geojson, null, 2);
    return notam.notam_text;
  }, [tab, notam, briefMarkdown]);

  const [copyFailed, setCopyFailed] = useState(false);
  const handleCopy = async () => {
    if (!activeText) return;
    try {
      await navigator.clipboard.writeText(activeText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard access can be refused (insecure origin, permissions): say so, offer download
      setCopyFailed(true);
      setTimeout(() => setCopyFailed(false), 2600);
    }
  };

  const saveFile = (text: string, type: string, name: string) => {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownload = () => {
    if (tab === "brief") {
      saveFile(briefMarkdown, "text/markdown", "4d-daos-executive-brief.md");
      return;
    }
    if (!notam) return;
    if (tab === "notam") {
      saveFile(notam.notam_text, "text/plain", "4d-daos-notam.txt");
      return;
    }
    saveFile(JSON.stringify(notam.aixm_geojson, null, 2), "application/geo+json", "4d-daos-hazard-slices.geojson");
  };

  const handlePrintBrief = () => {
    const win = window.open("", "_blank", "width=820,height=720");
    if (!win) return;
    const pre = win.document.createElement("pre");
    pre.style.fontFamily = "ui-monospace, Menlo, monospace";
    pre.style.whiteSpace = "pre-wrap";
    pre.style.lineHeight = "1.55";
    pre.style.padding = "28px";
    pre.style.color = "#111827";
    pre.textContent = briefMarkdown;
    win.document.title = "4D-DAOS Executive Brief";
    win.document.body.appendChild(pre);
    win.focus();
    win.print();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog glass-panel" onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <FileCode2 size={17} color="#e4e4e7" />
            <div>
              <div style={{ fontWeight: 600, fontSize: 14 }}>
                Export
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                NOTAM text, GeoJSON of the closure volumes, and a summary report
              </div>
            </div>
          </div>
          <button className="play-btn" onClick={onClose} title="Close">
            <X size={15} />
          </button>
        </div>

        <div className="rail-tabs">
          <button
            className={`rail-tab ${tab === "notam" ? "active" : ""}`}
            onClick={() => setTab("notam")}
          >
            NOTAM
          </button>
          <button
            className={`rail-tab ${tab === "geojson" ? "active" : ""}`}
            onClick={() => setTab("geojson")}
          >
            GeoJSON
          </button>
          <button
            className={`rail-tab ${tab === "brief" ? "active" : ""}`}
            onClick={() => setTab("brief")}
          >
            Summary
          </button>
        </div>

        {tab !== "brief" && (loading || !notam) ? (
          <div style={{ padding: 32, textAlign: "center", color: "var(--text-secondary)" }}>
            Generating Digital NOTAM &amp; 4D GeoJSON features...
          </div>
        ) : (
          <>
            <pre className="notam-pre">{activeText}</pre>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn-action" onClick={handleCopy}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                <span>
                  {copyFailed
                    ? "Copy blocked: use download"
                    : copied
                    ? "Copied"
                    : tab === "brief"
                    ? "Copy Brief"
                    : tab === "geojson"
                    ? "Copy GeoJSON"
                    : "Copy NOTAM"}
                </span>
              </button>
              {tab === "brief" && (
                <button className="btn-action" onClick={handlePrintBrief}>
                  <Printer size={14} />
                  <span>Print / Save PDF</span>
                </button>
              )}
              <button className="btn-action primary" onClick={handleDownload}>
                <Download size={14} />
                <span>
                  {tab === "brief"
                    ? "Download summary (.md)"
                    : tab === "notam"
                    ? "Download NOTAM (.txt)"
                    : "Download GeoJSON"}
                </span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
