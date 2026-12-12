import React from "react";
import { Keyboard, X } from "lucide-react";

interface HotkeysModalProps {
  onClose: () => void;
}

const SHORTCUTS: [string, string][] = [
  ["1 / 2 / 3", "Dynamic / static / compare"],
  ["Space", "Play or pause"],
  ["H", "Side-on view"],
  ["T", "Space-time view: height is time"],
  ["G", "Globe"],
  ["S", "Satellites and debris"],
  ["A", "Controller approval for reopening"],
  ["C", "Follow the selected flight"],
  ["D", "Spotlight the closures: hide traffic, frame the footprint"],
  ["F", "Hide panels"],
  ["?", "This list"],
  ["Esc", "Cancel pin, stop following, close dialogs"],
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
                Keyboard shortcuts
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
          <div className="section-title">Suggested walkthrough</div>
          <div style={{ fontSize: 11, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            The <strong style={{ color: "var(--text-primary)" }}>guided tour</strong> (book icon, top right) walks the Iberia reentry from the static closure to the re-plan and the independent check, then a Caribbean launch breakup from the climb to the hazard area for ships. Then:<br />
            1. Switch to <strong style={{ color: "var(--text-primary)" }}>compare (3)</strong> and the{" "}
            <strong style={{ color: "var(--text-primary)" }}>side-on view (H)</strong> to show the static closure next to the band-by-band volumes.<br />
            2. Turn a <strong style={{ color: "var(--text-primary)" }}>tracking sensor</strong> off: the volumes widen. Press <kbd className="kbd-cap mono">A</kbd> to require controller approval before a band reopens.<br />
            3. Click a rerouted flight and press <kbd className="kbd-cap mono">C</kbd> to follow it around the debris.<br />
            4. Press <kbd className="kbd-cap mono">G</kbd> for the globe and click <strong style={{ color: "var(--text-primary)" }}>Plan burn</strong> to open the most likely close approach in orbit and size an avoidance burn.
          </div>
        </div>
      </div>
    </div>
  );
};
