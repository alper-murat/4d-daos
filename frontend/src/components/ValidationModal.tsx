import React from "react";
import { ShieldCheck, X } from "lucide-react";
import type { SimulationResponse, SurrogateValidationResponse } from "../types";

interface ValidationModalProps {
  validation: SurrogateValidationResponse | null;
  loading: boolean;
  sim: SimulationResponse | null;
  onClose: () => void;
}

export const ValidationModal: React.FC<ValidationModalProps> = ({
  validation,
  loading,
  sim,
  onClose,
}) => {
  const maxQ =
    validation?.band_quantiles_km.reduce((m, b) => Math.max(m, b.conformal_q_km), 1) ?? 45;

  // SVG calibration reliability chart coordinates (75..100%)
  const chartW = 280;
  const chartH = 160;
  const padL = 34;
  const padB = 24;
  const padT = 12;
  const padR = 14;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;
  const toX = (pct: number) => padL + ((pct - 75) / 25) * plotW;
  const toY = (pct: number) => padT + (1 - (pct - 75) / 25) * plotH;

  const empPoints = (validation?.calibration_curve ?? [])
    .map((pt) => `${toX(pt.nominal_pct).toFixed(1)},${toY(pt.empirical_pct).toFixed(1)}`)
    .join(" ");

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-dialog glass-panel"
        style={{ width: "min(680px, 95vw)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ShieldCheck size={17} color="#22c55e" />
            <div>
              <div style={{ fontWeight: 600, fontSize: 14, color: "var(--text-primary)" }}>
                Split Conformal AI Validation &amp; Calibration Proof
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                Empirical boundary coverage vs. 3-DOF Monte Carlo ground truth
              </div>
            </div>
          </div>
          <button className="play-btn" onClick={onClose} title="Close">
            <X size={15} />
          </button>
        </div>

        {loading || !validation ? (
          <div style={{ padding: 28, textAlign: "center", color: "var(--text-secondary)" }}>
            Loading conformal calibration bundle...
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {/* Summary Strip */}
            <div
              className="telemetry-mini-grid"
              style={{
                gridTemplateColumns: "repeat(4, 1fr)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 5,
                overflow: "hidden",
              }}
            >
              <div className="telemetry-cell">
                <div className="telemetry-cell-label">Empirical Coverage</div>
                <div className="telemetry-cell-val mono" style={{ color: "#86efac" }}>
                  {validation.empirical_coverage_pct.toFixed(1)}%
                </div>
              </div>
              <div className="telemetry-cell">
                <div className="telemetry-cell-label">Nominal Target</div>
                <div className="telemetry-cell-val mono">
                  {validation.target_coverage_pct.toFixed(1)}%
                </div>
              </div>
              <div className="telemetry-cell">
                <div className="telemetry-cell-label">Speedup vs MC</div>
                <div className="telemetry-cell-val mono">
                  {sim ? `${sim.engine_metrics.speedup_factor}×` : "--"}
                </div>
              </div>
              <div className="telemetry-cell">
                <div className="telemetry-cell-label">Live Max Pc</div>
                <div
                  className="telemetry-cell-val mono"
                  style={{ color: !sim || sim.economics.risk_compliant ? "#86efac" : "#f87171" }}
                >
                  {sim ? sim.economics.max_aircraft_risk_pc.toExponential(1) : "--"}
                </div>
              </div>
            </div>

            {/* Reliability Plot + Band Quantiles Side by Side */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div
                style={{
                  background: "var(--bg-card)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 5,
                  padding: "10px 12px",
                }}
              >
                <div className="section-title" style={{ marginBottom: 6 }}>
                  <span>Conformal Reliability Curve</span>
                  <span className="mono">
                    held-out N={validation.n_test_slices.toLocaleString()}
                  </span>
                </div>
                <svg width="100%" viewBox={`0 0 ${chartW} ${chartH}`} style={{ display: "block" }}>
                  {[80, 90, 95, 100].map((v) => (
                    <g key={v}>
                      <line
                        x1={padL}
                        y1={toY(v)}
                        x2={chartW - padR}
                        y2={toY(v)}
                        stroke="rgba(255,255,255,0.06)"
                      />
                      <text
                        x={padL - 5}
                        y={toY(v) + 3}
                        textAnchor="end"
                        fill="#71717a"
                        fontSize="8.5"
                        fontFamily="var(--font-mono)"
                      >
                        {v}%
                      </text>
                      <text
                        x={toX(v)}
                        y={chartH - 6}
                        textAnchor="middle"
                        fill="#71717a"
                        fontSize="8.5"
                        fontFamily="var(--font-mono)"
                      >
                        {v}%
                      </text>
                    </g>
                  ))}
                  {/* Ideal y = x diagonal */}
                  <line
                    x1={toX(75)}
                    y1={toY(75)}
                    x2={toX(100)}
                    y2={toY(100)}
                    stroke="rgba(255,255,255,0.22)"
                    strokeDasharray="3 3"
                  />
                  {/* Empirical calibrated curve */}
                  {empPoints && (
                    <polyline
                      fill="none"
                      stroke="#22c55e"
                      strokeWidth={2}
                      points={empPoints}
                    />
                  )}
                  {validation.calibration_curve.map((pt) => (
                    <circle
                      key={pt.nominal_pct}
                      cx={toX(pt.nominal_pct)}
                      cy={toY(pt.empirical_pct)}
                      r={3}
                      fill="#86efac"
                    />
                  ))}
                </svg>
              </div>

              <div
                style={{
                  background: "var(--bg-card)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 5,
                  padding: "10px 12px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                }}
              >
                <div className="section-title" style={{ marginBottom: 8 }}>
                  <span>Calibrated Margin Quantiles (q̂)</span>
                  <span className="mono">km</span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
                  {validation.band_quantiles_km.map((b) => {
                    const pct = Math.min(100, (b.conformal_q_km / Math.max(maxQ, 1)) * 100);
                    return (
                      <div key={b.band_id} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5 }}>
                          <span className="mono" style={{ color: "var(--text-secondary)" }}>
                            {b.band_label}
                          </span>
                          <span className="mono" style={{ color: "var(--text-primary)", fontWeight: 600 }}>
                            ±{b.conformal_q_km.toFixed(1)} km
                          </span>
                        </div>
                        <div className="hero-compare-bar">
                          <div
                            className="hero-compare-fill"
                            style={{ width: `${pct}%`, background: "#38bdf8" }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 8 }}>
                  q̂ is the split-conformal 95% margin from calibration runs; coverage is measured on separate held-out runs. Margins scale up with wind uncertainty and stricter Pc targets, never below q̂.
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
