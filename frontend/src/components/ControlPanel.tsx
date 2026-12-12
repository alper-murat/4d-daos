import React from "react";
import { Crosshair, PanelLeftClose, RefreshCw } from "lucide-react";
import type {
  BreakupEventKey,
  ConjunctionsResponse,
  EngineMode,
  OrbitalBreakup,
  SensorLocks,
  SimulationRequest,
  SimulationResponse,
  WatchlistResponse,
} from "../types";
import { WatchlistTab, fmtSpan, fmtUtc } from "./WatchlistTab";
import { BreakupTab } from "./BreakupTab";
import { ConjunctionsTab } from "./ConjunctionsTab";
import { type CloudModel, FRAGMENT_ID_BASE } from "../breakup";

export type ControlTab = "setup" | "whatif" | "bands" | "space";
export type SpaceView = "reentries" | "breakup" | "conjunctions";

interface ControlPanelProps {
  tab: ControlTab;
  onTabChange: (tab: ControlTab) => void;
  spaceView: SpaceView;
  onSpaceViewChange: (view: SpaceView) => void;
  request: SimulationRequest;
  sim: SimulationResponse | null;
  loading: boolean;
  onUpdateRequest: (patch: Partial<SimulationRequest>) => void;
  currentTimeMin: number;
  onCollapse: () => void;
  globalStats: { total: number; shown: number; source: string };
  onRefreshGlobal: () => void;
  spaceStats: { count: number; source: string };
  onRefreshSpace: () => void;
  onOpenValidation: () => void;
  authorityGateMode: boolean;
  onToggleAuthorityGate: () => void;
  bandHoldExtraMin: Record<string, number>;
  approvedBands: Record<string, boolean>;
  onApproveBand: (bandId: string) => void;
  onHoldBand: (bandId: string) => void;
  sensors: SensorLocks;
  onToggleSensor: (key: keyof SensorLocks) => void;
  dropPinMode: boolean;
  onToggleDropPin: () => void;
  watchlist: WatchlistResponse | null;
  watchlistError: string | null;
  onPlanTracked: (noradId: number) => void;
  breakup: OrbitalBreakup | null;
  breakupModel: CloudModel | null;
  breakupLoading: boolean;
  breakupError: string | null;
  onRunBreakup: (event: BreakupEventKey, altKm: number) => void;
  onClearBreakup: () => void;
  breakupP: number;
  onScrubBreakup: (p: number) => void;
  breakupPlaying: boolean;
  onToggleBreakupPlay: () => void;
  conjunctions: ConjunctionsResponse | null;
  conjunctionsLoading: boolean;
  conjunctionsError: string | null;
  onScreenConjunctions: () => void;
  onClearConjunctions: () => void;
  conjunctionsWithBreakup: boolean;
  onToggleConjunctionsBreakup: () => void;
  selectedConjunction: string | null;
  onSelectConjunction: (id: string | null) => void;
}

const SENSOR_CHIPS: [keyof SensorLocks, string][] = [
  ["operator_telemetry", "Telemetry"],
  ["primary_radar", "Radar"],
  ["space_ir", "Space IR"],
];

const RISK_TARGETS: { val: number; label: string }[] = [
  { val: 1e-6, label: "10⁻⁶" },
  { val: 1e-7, label: "10⁻⁷" },
  { val: 1e-8, label: "10⁻⁸" },
];

/** How far ahead the reentry is predicted; the window is ±20% of it (backend rule). */
const REENTRY_LEADS: { lead: number; label: string; title: string }[] = [
  { lead: 30, label: "30 min", title: "Plan made 30 min before predicted reentry (±6 min window)" },
  { lead: 15, label: "15 min", title: "Plan made 15 min before predicted reentry (±3 min window)" },
  { lead: 5, label: "5 min", title: "Plan made 5 min before predicted reentry (±1 min window)" },
  { lead: 0, label: "Seen", title: "Breakup observed: time and place known" },
];

const fmtMin = (m: number) => (Number.isInteger(m) ? String(m) : m.toFixed(1));

const Switch: React.FC<{ on: boolean; onChange: () => void; label: string }> = ({ on, onChange, label }) => (
  <button
    className={`switch ${on ? "on" : ""}`}
    role="switch"
    aria-checked={on}
    aria-label={label}
    onClick={onChange}
  >
    <span className="switch-knob" />
  </button>
);

const Slider: React.FC<{
  label: string;
  value: string;
  min: number;
  max: number;
  step: number;
  current: number;
  onChange: (v: number) => void;
}> = ({ label, value, min, max, step, current, onChange }) => (
  <label className="slider-row">
    <span className="slider-label">
      <span>{label}</span>
      <span className="mono">{value}</span>
    </span>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={current}
      onChange={(e) => onChange(parseFloat(e.target.value))}
    />
  </label>
);

export const ControlPanel: React.FC<ControlPanelProps> = ({
  tab,
  onTabChange: setTab,
  spaceView,
  onSpaceViewChange: setSpaceView,
  request,
  sim,
  loading,
  onUpdateRequest,
  currentTimeMin,
  onCollapse,
  globalStats,
  onRefreshGlobal,
  spaceStats,
  onRefreshSpace,
  onOpenValidation,
  authorityGateMode,
  onToggleAuthorityGate,
  bandHoldExtraMin,
  approvedBands,
  onApproveBand,
  onHoldBand,
  sensors,
  onToggleSensor,
  dropPinMode,
  onToggleDropPin,
  watchlist,
  watchlistError,
  onPlanTracked,
  breakup,
  breakupModel,
  breakupLoading,
  breakupError,
  onRunBreakup,
  onClearBreakup,
  breakupP,
  onScrubBreakup,
  breakupPlaying,
  onToggleBreakupPlay,
  conjunctions,
  conjunctionsLoading,
  conjunctionsError,
  onScreenConjunctions,
  onClearConjunctions,
  conjunctionsWithBreakup,
  onToggleConjunctionsBreakup,
  selectedConjunction,
  onSelectConjunction,
}) => {
  const metrics = sim?.engine_metrics;
  const lockedCount = SENSOR_CHIPS.filter(([key]) => sensors[key]).length;
  const snappedMin = Math.max(0, Math.min(60, Math.floor(currentTimeMin / 2) * 2));
  const activeSlicesNow = new Set(
    (sim?.hazard_slices ?? []).filter((s) => s.time_min === snappedMin).map((s) => s.band_id)
  );
  const isCustom =
    request.scenario_id === "custom_global" &&
    request.custom_breakup_lat !== undefined &&
    request.custom_breakup_lon !== undefined;

  const setEngine = (engine: EngineMode) => onUpdateRequest({ engine });
  const isReentry =
    sim?.scenario.event_type === "reentry" || request.scenario_id === "iberian_reentry";
  const reentryWindow = sim?.reentry_window ?? null;
  const trackedEntry =
    request.scenario_id === "tracked_reentry"
      ? watchlist?.entries.find((e) => e.norad_id === request.tracked_norad_id) ?? null
      : null;
  const trackedFragment =
    request.scenario_id === "tracked_reentry" && (request.tracked_norad_id ?? 0) >= FRAGMENT_ID_BASE
      ? breakup?.first_reentries.find((r) => r.id === request.tracked_norad_id) ?? null
      : null;
  const requestedLead = request.reentry_lead_min ?? 15;
  // A fragment that comes down soon after its breakup can't be forecast further ahead than that
  const leadCapped =
    trackedFragment !== null && reentryWindow !== null && requestedLead > 0 && reentryWindow.lead_min < requestedLead;

  return (
    <aside className="left-rail glass-panel">
      {/* Header, tabs and the Space sub-tabs stay put while the panel scrolls */}
      <div className="rail-sticky-head">
      <header className="panel-header">
        <span className="panel-title">
          Controls
          {loading && <RefreshCw size={11} className="spin muted" />}
        </span>
        <button className="icon-btn small" onClick={onCollapse} title="Hide panel" aria-label="Hide panel">
          <PanelLeftClose size={14} />
        </button>
      </header>

      <nav className="text-tabs panel-tabs">
        <button className={tab === "setup" ? "on" : ""} onClick={() => setTab("setup")}>
          Setup
        </button>
        <button className={tab === "whatif" ? "on" : ""} onClick={() => setTab("whatif")}>
          What-if
        </button>
        <button className={tab === "bands" ? "on" : ""} onClick={() => setTab("bands")}>
          Bands
        </button>
        <button
          className={tab === "space" ? "on" : ""}
          onClick={() => setTab("space")}
          title="Objects in decaying orbits, and breakups in orbit"
        >
          Space
        </button>
      </nav>
      {tab === "space" && (
        <div className="segmented full space-subtabs">
          <button
            className={`seg ${spaceView === "reentries" ? "on" : ""}`}
            onClick={() => setSpaceView("reentries")}
          >
            Reentries
          </button>
          <button
            className={`seg ${spaceView === "breakup" ? "on" : ""}`}
            onClick={() => setSpaceView("breakup")}
            title="Simulate a breakup in orbit and its fragment cloud"
          >
            Breakup
          </button>
          <button
            className={`seg ${spaceView === "conjunctions" ? "on" : ""}`}
            onClick={() => setSpaceView("conjunctions")}
            title="Close approaches between tracked objects in the next day"
          >
            Conjunctions
          </button>
        </div>
      )}
      </div>

      {tab === "setup" && (
        <>
          <section className="panel-section">
            <div className="section-label">
              <span>Engine</span>
              <button className="link" onClick={onOpenValidation}>
                Calibration
              </button>
            </div>
            <div className="segmented full">
              <button
                className={`seg ${request.engine === "surrogate" ? "on" : ""}`}
                onClick={() => setEngine("surrogate")}
              >
                ML surrogate
              </button>
              <button
                className={`seg ${request.engine === "monte_carlo" ? "on" : ""}`}
                onClick={() => setEngine("monte_carlo")}
                title={`${request.num_fragments.toLocaleString()} fragments`}
              >
                Monte Carlo
              </button>
            </div>
            {metrics && (
              <div className="meta-line" title={`${metrics.compute_time_ms} ms compute`}>
                <span>
                  {metrics.engine_used === "surrogate"
                    ? `${metrics.speedup_factor}× faster · ${Math.round(metrics.conformal_coverage_pct ?? 0)}% coverage · ±${Math.round(metrics.conformal_margin_km)} km`
                    : `${Math.round(metrics.compute_time_ms)} ms${
                        metrics.conformal_coverage_pct !== null
                          ? ` · ${Math.round(metrics.conformal_coverage_pct)}% coverage`
                          : ""
                      } · ±${Math.round(metrics.conformal_margin_km)} km`}
                </span>
              </div>
            )}
            {metrics?.engine_note && <p className="note warn">{metrics.engine_note}</p>}
          </section>

          {isReentry && (
            <section className="panel-section">
              {trackedFragment && (
                <p className="note">
                  <strong>{trackedFragment.name}</strong> is a fragment of the breakup in orbit. It comes down{" "}
                  {trackedFragment.hours_after_breakup < 1
                    ? `${fmtMin(Math.round(trackedFragment.hours_after_breakup * 600) / 10)} min`
                    : fmtSpan(trackedFragment.hours_after_breakup)}{" "}
                  after it, at {fmtUtc(trackedFragment.reentry_utc)}: this is the plan for that descent.
                  {leadCapped &&
                    ` That is too soon to forecast it ${requestedLead} min ahead: the plan is made at the breakup, ${fmtMin(
                      Math.round(reentryWindow!.lead_min * 10) / 10
                    )} min before.`}
                </p>
              )}
              {trackedEntry && (
                <p className="note">
                  <strong>{trackedEntry.name}</strong> comes down {fmtUtc(trackedEntry.reentry_utc)} ±{" "}
                  {fmtSpan(trackedEntry.window_half_h)} by its decay estimate: about{" "}
                  {Math.max(1, Math.round((trackedEntry.window_half_h * 120) / 89))} orbits, too wide to
                  close anything. Where it falls is known only on the final pass, so this is the plan for
                  that pass at the nominal time; the forecast buttons set how close to it the plan is made.
                </p>
              )}
              <div className="section-label">
                <span>Reentry forecast</span>
                {reentryWindow && (
                  <span className="muted mono">
                    {reentryWindow.half_width_min > 0 ? `±${fmtMin(reentryWindow.half_width_min)} min` : "observed"}
                  </span>
                )}
              </div>
              <div className="segmented full">
                {REENTRY_LEADS.map((opt) => (
                  <button
                    key={opt.lead}
                    className={`seg ${(request.reentry_lead_min ?? 15) === opt.lead ? "on" : ""}`}
                    onClick={() => onUpdateRequest({ reentry_lead_min: opt.lead })}
                    title={opt.title}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {reentryWindow && (
                <div className="meta-line">
                  <span>
                    {reentryWindow.half_width_min > 0
                      ? `Breakup T+0–${fmtMin(reentryWindow.closes_min)} min · ±${Math.round(reentryWindow.along_track_km).toLocaleString()} km of track`
                      : "Breakup seen at T+0 · position known"}
                  </span>
                </div>
              )}
              {(request.reentry_lead_min ?? 15) > 0 && (
                <div className="field-row" title="Once sensors see the breakup, its time and place are known: re-run the debris from it and re-issue the closures from the next 2-minute slot">
                  <span>
                    Re-plan when breakup is seen
                    {reentryWindow?.replan_min != null && (
                      <span className="muted"> · T+{fmtMin(reentryWindow.replan_min)}</span>
                    )}
                  </span>
                  <Switch
                    label="Re-plan when breakup is seen"
                    on={request.replan_on_breakup ?? false}
                    onChange={() => onUpdateRequest({ replan_on_breakup: !(request.replan_on_breakup ?? false) })}
                  />
                </div>
              )}
              <p className="note">
                Reentry debris is too scattered to split sideways, so the footprint is cut into 150 km stretches
                along the track. Each stretch closes, band by band, only while debris is crossing it.
              </p>
            </section>
          )}

          <section className="panel-section">
            <div className="section-label">
              <span>Breakup</span>
              {isCustom && (
                <span className="muted mono">
                  {request.custom_breakup_lat!.toFixed(2)}°, {request.custom_breakup_lon!.toFixed(2)}°
                </span>
              )}
            </div>
            <button className={`btn-action ${dropPinMode ? "active" : ""}`} onClick={onToggleDropPin}>
              <Crosshair size={13} />
              <span>
                {dropPinMode ? "Click the map (Esc to cancel)" : isCustom ? "Move breakup point" : "Place breakup on map"}
              </span>
            </button>
            {isCustom && (
              <Slider
                label="Heading"
                value={`${(request.custom_heading_deg ?? 85).toFixed(0)}°`}
                min={0}
                max={355}
                step={5}
                current={request.custom_heading_deg ?? 85}
                onChange={(v) => onUpdateRequest({ custom_heading_deg: v })}
              />
            )}
          </section>

          <section className="panel-section">
            <div className="section-label">
              <span>Data</span>
              {metrics && (
                <span className="muted" title={`Wind: ${metrics.wind_source} · Traffic: ${metrics.flight_source}`}>
                  {metrics.wind_source.includes("live") || metrics.flight_source.includes("live")
                    ? "live"
                    : metrics.flight_source === "scripted-flights"
                      ? metrics.wind_source.startsWith("gfs-archive")
                        ? "archived"
                        : "built-in"
                      : metrics.flight_source.startsWith("synthetic")
                        ? "synthetic"
                        : "cached"}
                </span>
              )}
            </div>
            <div className="field-row">
              <span>
                Live wind <span className="muted">· Open-Meteo</span>
              </span>
              <Switch
                label="Live wind"
                on={request.use_live_wind}
                onChange={() => onUpdateRequest({ use_live_wind: !request.use_live_wind })}
              />
            </div>
            <div className="field-row">
              <span>
                Live traffic <span className="muted">· OpenSky</span>
              </span>
              <Switch
                label="Live traffic"
                on={request.use_live_flights}
                onChange={() => onUpdateRequest({ use_live_flights: !request.use_live_flights })}
              />
            </div>
          </section>

          <section className="panel-section">
            <div className="section-label">
              <span>Tracking sensors</span>
              <span className={lockedCount === 3 ? "muted" : lockedCount === 0 ? "text-bad" : "text-warn"}>
                {lockedCount === 0 ? "no track" : `${lockedCount} of 3 locked`}
              </span>
            </div>
            <div className="chip-row">
              {SENSOR_CHIPS.map(([key, label]) => (
                <button
                  key={key}
                  className={`chip ${sensors[key] ? "on" : ""}`}
                  onClick={() => onToggleSensor(key)}
                  aria-pressed={sensors[key]}
                  title="Toggle this sensor's track. Locked sensors are fused by inverse-variance weighting; fewer sensors widen the debris volumes."
                >
                  {label}
                </button>
              ))}
            </div>
            {metrics && metrics.sensor_sigma_km !== null && (
              <div className="meta-line">
                <span>
                  Position error {metrics.sensor_sigma_km.toFixed(2)} km · uncertainty {metrics.effective_uncertainty_scale.toFixed(2)}×
                  {metrics.uncertainty_capped ? " (max)" : ""}
                </span>
              </div>
            )}
          </section>

          <footer className="panel-footer meta-line">
            <span>
              {globalStats.shown.toLocaleString()} planes · {spaceStats.count} satellites
            </span>
            <button
              className="icon-btn small"
              onClick={() => {
                onRefreshGlobal();
                onRefreshSpace();
              }}
              title={`Refresh live traffic (${globalStats.source}) and satellites (${spaceStats.source})`}
              aria-label="Refresh live traffic and satellites"
            >
              <RefreshCw size={12} />
            </button>
          </footer>
        </>
      )}

      {tab === "whatif" && (
        <section className="panel-section">
          <Slider
            label="Wind speed"
            value={`${request.wind_speed_multiplier.toFixed(2)}×`}
            min={0.4}
            max={2.2}
            step={0.05}
            current={request.wind_speed_multiplier}
            onChange={(v) => onUpdateRequest({ wind_speed_multiplier: v })}
          />
          <Slider
            label="Wind direction shift"
            value={`${request.wind_dir_offset_deg >= 0 ? "+" : ""}${request.wind_dir_offset_deg.toFixed(0)}°`}
            min={-60}
            max={60}
            step={5}
            current={request.wind_dir_offset_deg}
            onChange={(v) => onUpdateRequest({ wind_dir_offset_deg: v })}
          />
          <Slider
            label="Breakup altitude"
            value={`${request.breakup_alt_km.toFixed(0)} km`}
            min={45}
            // The Flight 8 replay breaks up past the top of its climb, at 131 km
            max={request.scenario_id === "starship_flight8" ? 150 : 90}
            step={1}
            current={request.breakup_alt_km}
            onChange={(v) => onUpdateRequest({ breakup_alt_km: v })}
          />
          <Slider
            label="Uncertainty"
            value={
              metrics && Math.abs(metrics.effective_uncertainty_scale - request.uncertainty_scale) > 0.005
                ? `${request.uncertainty_scale.toFixed(2)}× → ${metrics.effective_uncertainty_scale.toFixed(2)}×`
                : `${request.uncertainty_scale.toFixed(2)}×`
            }
            min={0.8}
            max={2.5}
            step={0.05}
            current={request.uncertainty_scale}
            onChange={(v) => onUpdateRequest({ uncertainty_scale: v })}
          />
          <div className="slider-row">
            <span className="slider-label">
              <span>Risk target (max Pc per flight)</span>
            </span>
            <div className="segmented full">
              {RISK_TARGETS.map((opt) => (
                <button
                  key={opt.val}
                  className={`seg mono ${Math.abs(request.risk_threshold_pc - opt.val) < opt.val * 0.2 ? "on" : ""}`}
                  onClick={() => onUpdateRequest({ risk_threshold_pc: opt.val })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </section>
      )}

      {tab === "bands" && (
        <section className="panel-section">
          <div className="field-row">
            <span>
              Controller approval
              <span className="field-hint">Keep each band closed until approved (A)</span>
            </span>
            <Switch label="Controller approval" on={authorityGateMode} onChange={onToggleAuthorityGate} />
          </div>
          <div className="band-list">
            {(sim?.band_reopen_schedule ?? []).map((band) => {
              // The minutes the plan actually holds it (a hold stops at T+60), not those asked for
              const extraHold =
                (bandHoldExtraMin[band.band_id] ?? 0) > 0
                  ? 2 * new Set((sim?.hazard_slices ?? []).filter((sl) => sl.held && sl.band_id === band.band_id).map((sl) => sl.time_min)).size
                  : 0;
              // The plan already includes the hold (the backend keeps the band closed for it)
              const effectiveReopen = band.reopen_min;
              const rawActive = activeSlicesNow.has(band.band_id);
              const awaitingApproval =
                authorityGateMode &&
                band.first_active_min !== null &&
                currentTimeMin >= effectiveReopen &&
                !approvedBands[band.band_id];
              const isHeld = rawActive || awaitingApproval;
              const state = awaitingApproval ? "ready" : isHeld ? "closed" : "open";
              return (
                <div key={band.band_id} className="band-item">
                  <div className="row-between">
                    <span className="mono strong">{band.band_label}</span>
                    <span className={`status status-${state}`}>
                      {state === "ready" ? "Ready" : state === "closed" ? "Closed" : "Open"}
                    </span>
                  </div>
                  <div className="row-between">
                    <span className="muted">
                      {band.first_active_min === null
                        ? "Never affected"
                        : `Reopens T+${effectiveReopen} min${extraHold > 0 ? ` (held ${extraHold} min)` : ""}`}
                    </span>
                    {band.first_active_min !== null && isHeld && (
                      <span className="row-gap">
                        {awaitingApproval && (
                          <button className="link" onClick={() => onApproveBand(band.band_id)}>
                            Approve
                          </button>
                        )}
                        <button className="link" onClick={() => onHoldBand(band.band_id)}>
                          Hold 10 min
                        </button>
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {tab === "space" && (
        <>
          {spaceView === "conjunctions" ? (
            <ConjunctionsTab
              data={conjunctions}
              loading={conjunctionsLoading}
              error={conjunctionsError}
              onScreen={onScreenConjunctions}
              onClear={onClearConjunctions}
              breakupLabel={breakup ? `${breakup.label}, ${Math.round(breakup.alt_km)} km` : null}
              includeBreakup={conjunctionsWithBreakup}
              onToggleBreakup={onToggleConjunctionsBreakup}
              selectedId={selectedConjunction}
              onSelect={onSelectConjunction}
            />
          ) : spaceView === "reentries" ? (
            <WatchlistTab
              watchlist={watchlist}
              error={watchlistError}
              selectedNorad={request.scenario_id === "tracked_reentry" ? request.tracked_norad_id : undefined}
              onPlan={onPlanTracked}
            />
          ) : (
            <BreakupTab
              breakup={breakup}
              model={breakupModel}
              loading={breakupLoading}
              error={breakupError}
              onRun={onRunBreakup}
              onClear={onClearBreakup}
              timeP={breakupP}
              onScrub={onScrubBreakup}
              playing={breakupPlaying}
              onTogglePlay={onToggleBreakupPlay}
              selectedId={request.scenario_id === "tracked_reentry" ? request.tracked_norad_id : undefined}
              onPlan={onPlanTracked}
            />
          )}
        </>
      )}
    </aside>
  );
};
