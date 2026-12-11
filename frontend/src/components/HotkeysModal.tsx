import React from "react";
import { Keyboard, X } from "lucide-react";

interface HotkeysModalProps {
  onClose: () => void;
}

const SHORTCUTS: [string, string][] = [
  ["1 / 2 / 3", "Switch 4D-DAOS / Static / Compare"],
  ["Space", "Play / Pause 4D Timeline"],
  ["H", "Horizon 78° Broadside 4D View"],
  ["G", "Toggle 3D Earth Globe + Space View"],
  ["S", "Toggle LEO Satellites & Debris Layer"],
  ["A", "Toggle ANSP Human Release Gate"],
  ["C", "Follow Selected Jet (3D Chase Cam)"],
  ["F", "Focus Map / Zen Mode (Hide HUD)"],
  ["?", "Open Shortcut & Pitch Guide"],
  ["Esc", "Exit Pin / Chase Cam / Modals"],
];

export const HotkeysModal: React.FC<HotkeysModalProps> = ({ onClose }) => {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-dialog glass-panel"
        style={{ width: "min(560px, 94vw)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Keyboard size={16} color="#e4e4e7" />
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                Flight-Ops Hotkeys &amp; Live Pitch Guide
              </div>
              <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                Projector-ready controls for fast live demonstrations
              </div>
            </div>
          </div>
          <button className="play-btn" onClick={onClose} title="Close">
            <X size={15} />
          </button>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 6,
          }}
        >
          {SHORTCUTS.map(([keyLabel, desc]) => (
            <div
              key={keyLabel}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
                padding: "6px 8px",
                background: "var(--bg-card)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 4,
                fontSize: 11,
              }}
            >
              <span style={{ color: "var(--text-secondary)" }}>{desc}</span>
              <kbd className="kbd-cap mono">{keyLabel}</kbd>
            </div>
          ))}
        </div>

        <div
          style={{
            background: "var(--bg-card)",
            border: "1px solid var(--border-subtle)",
            borderRadius: 5,
            padding: "9px 11px",
            display: "flex",
            flexDirection: "column",
            gap: 5,
          }}
        >
          <div className="section-title">3-Minute Live Pitch Flow</div>
          <div style={{ fontSize: 11, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            1. Start in <strong style={{ color: "var(--text-primary)" }}>Compare (3)</strong> +{" "}
            <strong style={{ color: "var(--text-primary)" }}>Horizon (H)</strong> to contrast the monolithic red static NOTAM against top-down 4D slices.<br />
            2. Toggle a <strong style={{ color: "var(--text-primary)" }}>Sensor Fusion</strong> feed off: the backend re-fuses the remaining sensors and the hazard volumes widen, and press <kbd className="kbd-cap mono">A</kbd> for human-in-the-loop release approval.<br />
            3. Click any rerouted aircraft and press <kbd className="kbd-cap mono">C</kbd> to ride behind the 3D jet clearing the falling bolides.<br />
            4. Press <kbd className="kbd-cap mono">G</kbd> to zoom to the 3D Earth Globe and click <strong style={{ color: "var(--text-primary)" }}>PDAM +0.5 m/s</strong> to raise the closest satellite out of conjunction.
          </div>
        </div>
      </div>
    </div>
  );
};
