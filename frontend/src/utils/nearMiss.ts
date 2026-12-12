import type { NearMiss } from "../types";

/** "T+18:20" */
export function fmtSimTime(min: number): string {
  const s = Math.max(0, Math.round(min * 60));
  return `T+${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** "170 m" below a kilometre, "3.5 km" above */
export function fmtMiss(km: number): string {
  return km < 1 ? `${Math.max(10, Math.round(km * 100) * 10)} m` : `${km.toFixed(1)} km`;
}

/** What the 4D plan does with the flight instead, and how close debris comes then */
export function nearMissPlanText(nm: NearMiss): string {
  const clear = nm.plan_closest_km === null ? "no debris at its level" : `nearest debris ${Math.round(nm.plan_closest_km)} km`;
  if (nm.plan_status === "REROUTED") return `4D plan: rerouted, ${clear}`;
  if (nm.plan_status === "HELD") return `4D plan: held, ${clear}`;
  return `4D plan: not changed, ${clear}`;
}

/** The plan leaves this flight inside separation of debris: the check fails on it */
export function nearMissKept(nm: NearMiss): boolean {
  return nm.plan_status === "CLEAR" || (nm.plan_closest_km !== null && nm.plan_closest_km < 9.26);
}

/** Playback slows to a third around the near-miss being shown */
export function nearMissPlaybackRate(dtMin: number): number {
  const t = Math.max(0, Math.min(1, (Math.abs(dtMin) - 0.4) / 1.6));
  return 0.3 + 0.7 * t * t * (3 - 2 * t);
}
