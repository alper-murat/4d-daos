import type {
  GlobalPlanesResponse,
  NotamResponse,
  SafetyCheck,
  SimulationRequest,
  SimulationResponse,
  SpaceCatalogResponse,
  SurrogateValidationResponse,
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
