import React, { useMemo, useState } from "react";
import { Check, Copy, Download, FileCode2, Printer, X } from "lucide-react";
import type { ConjunctionAlert, NotamResponse, SimulationResponse } from "../types";

interface NotamModalProps {
  notam: NotamResponse | null;
  loading: boolean;
  sim: SimulationResponse | null;
  conjunctionAlert?: ConjunctionAlert | null;
  authoritySummary?: string;
  onClose: () => void;
}

type ModalTab = "notam" | "geojson" | "brief";

function buildExecutiveBriefMarkdown(
  sim: SimulationResponse | null,
  conjunctionAlert?: ConjunctionAlert | null,
  authoritySummary?: string
): string {
  if (!sim) return "No active simulation loaded.";
  const e = sim.economics;
  const m = sim.engine_metrics;
  const reopenLines = sim.band_reopen_schedule
    .map(
      (b) =>
        `- **${b.band_label}**: ${
          b.first_active_min === null
            ? "Unrestricted across full 60m window"
            : `Reopens at T+${b.reopen_min}m (Peak ${b.peak_area_km2.toLocaleString()} km²)`
        }`
    )
    .join("\n");

  const spaceLine = conjunctionAlert
    ? `${conjunctionAlert.assetName} (${conjunctionAlert.status}, closest approach ${conjunctionAlert.missDistanceKm} km at ${conjunctionAlert.altKm} km LEO)`
    : "Nominal LEO screening across ISS, Tiangong, EO flagships & tracked debris shells";

  return [
    `# 4D-DAOS Post-Incident Executive Brief`,
    ``,
    `**Scenario:** ${sim.scenario.name}  `,
    `**Affected FIRs:** ${sim.scenario.fir_codes}  `,
    `**Breakup Origin:** ${sim.scenario.breakup_lat.toFixed(2)}°, ${sim.scenario.breakup_lon.toFixed(2)}° @ ${sim.scenario.default_breakup_alt_km} km  `,
    `**Engine:** ${m.engine_used.toUpperCase()} (${m.compute_time_ms} ms compute · ${m.speedup_factor}× vs Monte Carlo · ${m.conformal_coverage_pct !== null ? `${m.conformal_coverage_pct}% held-out conformal coverage` : "reference Monte Carlo"})  `,
    `**Governance:** ${authoritySummary ?? "ANSP Human-in-the-Loop Release Protocol"}  `,
    ``,
    `## 1. Operational & Economic ROI`,
    `- **4D Airspace Saved:** ${e.volume_hours_saved_pct}% (${Math.round(e.volume_hours_daos).toLocaleString()} vs ${Math.round(e.volume_hours_static).toLocaleString()} km²·h static lock)`,
    `- **Flights Kept Operational:** ${e.flights_kept_operational} / ${e.static_blocked_flights} blocked by static NOTAM (${e.daos_rerouted_flights} dynamically rerouted, ${e.daos_held_flights} ground-held)`,
    `- **Estimated Direct Airline Savings:** $${e.total_economic_savings_usd.toLocaleString()} USD`,
    `- **Delay Avoided:** ${Math.round(e.delay_minutes_saved).toLocaleString()} min`,
    `- **Fuel & CO₂ Avoided:** ${Math.round(e.fuel_saved_kg).toLocaleString()} kg Jet-A · ${(e.co2_saved_kg / 1000).toFixed(1)} t CO₂`,
    ``,
    `## 2. Aviation Safety & Orbital Compliance`,
    `- **Target Risk Threshold (FAA/EASA Pc):** < ${m.risk_threshold_pc.toExponential(0)}`,
    `- **Peak Computed Aircraft Risk (4D-DAOS paths):** ${e.max_aircraft_risk_pc.toExponential(2)} (${e.risk_compliant ? "target met for every flight" : `${e.risk_violations} flight${e.risk_violations === 1 ? "" : "s"} above target: tactical ATC action required`})`,
    `- **Space Domain Screening (STM):** ${spaceLine}`,
    ``,
    `## 3. Top-Down Altitude Reopening Schedule`,
    reopenLines,
  ].join("\n");
}

export const NotamModal: React.FC<NotamModalProps> = ({
  notam,
  loading,
  sim,
  conjunctionAlert,
  authoritySummary,
  onClose,
}) => {
  const [tab, setTab] = useState<ModalTab>("notam");
  const [copied, setCopied] = useState(false);

  const briefMarkdown = useMemo(
    () => buildExecutiveBriefMarkdown(sim, conjunctionAlert, authoritySummary),
    [sim, conjunctionAlert, authoritySummary]
  );

  const activeText = useMemo(() => {
    if (tab === "brief") return briefMarkdown;
    if (!notam) return "";
    if (tab === "geojson") return JSON.stringify(notam.aixm_geojson, null, 2);
    return notam.notam_text;
  }, [tab, notam, briefMarkdown]);

  const handleCopy = async () => {
    if (!activeText) return;
    await navigator.clipboard.writeText(activeText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownload = () => {
    if (tab === "brief") {
      const blob = new Blob([briefMarkdown], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "4d-daos-executive-brief.md";
      a.click();
      URL.revokeObjectURL(url);
      return;
    }
    if (!notam) return;
    const blob = new Blob([JSON.stringify(notam.aixm_geojson, null, 2)], {
      type: "application/geo+json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "4d-daos-hazard-slices.geojson";
    a.click();
    URL.revokeObjectURL(url);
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
                Digital NOTAM, AIXM 4D GeoJSON &amp; Executive Brief
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Time-bounded altitude release advisory &amp; post-incident operational ROI report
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
            Digital NOTAM
          </button>
          <button
            className={`rail-tab ${tab === "geojson" ? "active" : ""}`}
            onClick={() => setTab("geojson")}
          >
            AIXM GeoJSON
          </button>
          <button
            className={`rail-tab ${tab === "brief" ? "active" : ""}`}
            onClick={() => setTab("brief")}
          >
            Executive Brief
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
                  {copied
                    ? "Copied"
                    : tab === "brief"
                    ? "Copy Brief"
                    : tab === "geojson"
                    ? "Copy GeoJSON"
                    : "Copy Digital NOTAM"}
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
                  {tab === "brief" ? "Download Brief (.md)" : "Download AIXM GeoJSON"}
                </span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
