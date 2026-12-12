import type {
  ConjunctionsResponse,
  GlobalPlanesResponse,
  NotamResponse,
  OrbitalBreakup,
  SafetyCheck,
  SimulationRequest,
  SimulationResponse,
  SpaceCatalogResponse,
  SurrogateValidationResponse,
  WatchlistResponse,
  WatchTrack,
} from "./types";

const API_BASE = "/api";

export async function runSimulation(
  req: SimulationRequest,
  signal?: AbortSignal
): Promise<SimulationResponse> {
  const res = await fetch(`${API_BASE}/simulate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Simulation failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export async function runSafetyCheck(
  req: SimulationRequest,
  signal?: AbortSignal
): Promise<SafetyCheck> {
  const res = await fetch(`${API_BASE}/safety-check`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Safety check failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export async function fetchNotam(req: SimulationRequest): Promise<NotamResponse> {
  const res = await fetch(`${API_BASE}/notam`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`NOTAM export failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export async function fetchGlobalPlanes(
  limit = 3500,
  forceRefresh = false
): Promise<GlobalPlanesResponse> {
  const res = await fetch(
    `${API_BASE}/global-planes?limit=${limit}&force_refresh=${forceRefresh}`
  );
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Global planes fetch failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export async function fetchLiveSpaceCatalog(
  forceRefresh = false
): Promise<SpaceCatalogResponse> {
  const res = await fetch(`${API_BASE}/space/live?force_refresh=${forceRefresh}`);
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Live space catalog fetch failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export async function fetchSurrogateValidation(): Promise<SurrogateValidationResponse> {
  const res = await fetch(`${API_BASE}/surrogate/validation`);
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Surrogate validation fetch failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export async function fetchReentryWatchlist(): Promise<WatchlistResponse> {
  const res = await fetch(`${API_BASE}/reentry/watchlist`);
  if (!res.ok) {
    throw new Error(`Reentry watchlist fetch failed (${res.status})`);
  }
  return res.json();
}

export async function fetchWatchTrack(noradId: number, signal?: AbortSignal): Promise<WatchTrack> {
  const res = await fetch(`${API_BASE}/reentry/watchlist/${noradId}/track`, { signal });
  if (!res.ok) {
    throw new Error(`Ground track fetch failed (${res.status})`);
  }
  return res.json();
}

export async function fetchOrbitalBreakup(
  event: string,
  altKm: number,
  signal?: AbortSignal
): Promise<OrbitalBreakup> {
  const q = new URLSearchParams({ event, alt_km: String(altKm) });
  const res = await fetch(`${API_BASE}/orbital-breakup?${q}`, { signal });
  if (!res.ok) {
    throw new Error(`Breakup simulation failed (${res.status})`);
  }
  return res.json();
}

export async function fetchConjunctions(
  breakup: { event: string; altKm: number } | null,
  signal?: AbortSignal
): Promise<ConjunctionsResponse> {
  const q = new URLSearchParams();
  if (breakup) {
    q.set("breakup_event", breakup.event);
    q.set("breakup_alt_km", String(breakup.altKm));
  }
  const res = await fetch(`${API_BASE}/conjunctions${q.toString() ? `?${q}` : ""}`, { signal });
  if (!res.ok) {
    throw new Error(`Conjunction screening failed (${res.status})`);
  }
  return res.json();
}
