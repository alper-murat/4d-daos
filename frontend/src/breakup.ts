/**
 * Orbital breakup cloud, propagated in the browser.
 *
 * Mirrors backend app/orbital_breakup.py exactly: a and e are interpolated between the
 * keyframes the backend sends; node, perigee and mean anomaly follow their J2 rates, which
 * change linearly between keyframes (the trapezoid rule). So the cloud drawn here and the
 * reentry points the planner uses agree.
 */
import type { OrbitalBreakup } from "./types";

const MU = 398600.4418; // km^3/s^2
export const EARTH_RADIUS_KM = 6378.137;
const J2 = 1.08262668e-3;
const TWO_PI = 2 * Math.PI;
const DEG = 180 / Math.PI;

export const HORIZON_H = 8760;
/** Synthetic ids of fragments (backend FRAGMENT_ID_BASE + index) */
export const FRAGMENT_ID_BASE = 9_000_000;

/** J2 secular rates (rad/s) of node, argument of perigee and mean anomaly. */
const secularRates = (aIn: number, eIn: number, inc: number): [number, number, number] => {
  const a = Math.max(aIn, EARTH_RADIUS_KM + 50);
  const e = Math.min(Math.max(eIn, 0), 0.95);
  const n = Math.sqrt(MU / (a * a * a));
  const p = a * (1 - e * e);
  const k = J2 * (EARTH_RADIUS_KM / p) ** 2;
  const c = Math.cos(inc);
  return [
    -1.5 * n * k * c,
    0.75 * n * k * (5 * c * c - 1),
    n * (1 + 0.75 * k * Math.sqrt(1 - e * e) * (3 * c * c - 1)),
  ];
};

/** Greenwich mean sidereal time (degrees), as backend gmst_deg. */
export const gmstDeg = (ms: number): number => {
  const jd = ms / 86400000 + 2440587.5;
  const g = (280.46061837 + 360.98564736629 * (jd - 2451545)) % 360;
  return g < 0 ? g + 360 : g;
};

const wrap180 = (lon: number): number => {
  const w = (lon + 180) % 360;
  return (w < 0 ? w + 360 : w) - 180;
};

export interface CloudModel {
  count: number;
  keys: number; // keyframes per fragment
  keyS: Float64Array;
  epochMs: number;
  ids: Int32Array;
  sizeCm: Float32Array;
  inc: Float64Array;
  decayS: Float64Array; // Infinity if it stays up
  a: Float64Array; // [j * keys + k]
  e: Float64Array;
  raan: Float64Array;
  argp: Float64Array;
  m: Float64Array;
  raanRate: Float64Array;
  argpRate: Float64Array;
  mRate: Float64Array;
  parent: { a: number; inc: number; raan0: number; raanRate: number };
}

export const prepareCloud = (b: OrbitalBreakup): CloudModel => {
  const count = b.fragments.length;
  const keys = b.key_times_h.length;
  const keyS = Float64Array.from(b.key_times_h, (h) => h * 3600);
  const size = count * keys;
  const model: CloudModel = {
    count,
    keys,
    keyS,
    epochMs: Date.parse(b.epoch_utc),
    ids: new Int32Array(count),
    sizeCm: new Float32Array(count),
    inc: new Float64Array(count),
    decayS: new Float64Array(count),
    a: new Float64Array(size),
    e: new Float64Array(size),
    raan: new Float64Array(size),
    argp: new Float64Array(size),
    m: new Float64Array(size),
    raanRate: new Float64Array(size),
    argpRate: new Float64Array(size),
    mRate: new Float64Array(size),
    parent: { a: 0, inc: 0, raan0: 0, raanRate: 0 },
  };
  b.fragments.forEach((f, j) => {
    model.ids[j] = f.id;
    model.sizeCm[j] = f.size_cm;
    model.inc[j] = f.inc;
    model.decayS[j] = f.decay_h === null ? Infinity : f.decay_h * 3600;
    const base = j * keys;
    for (let k = 0; k < keys; k++) {
      const i = base + k;
      model.a[i] = f.a_km[k];
      model.e[i] = f.e[k];
      const [rd, ad, md] = secularRates(f.a_km[k], f.e[k], f.inc);
      model.raanRate[i] = rd;
      model.argpRate[i] = ad;
      model.mRate[i] = md;
    }
    // Angles at each keyframe by the trapezoid rule over the keyframe rates
    model.raan[base] = f.raan0;
    model.argp[base] = f.argp0;
    model.m[base] = f.m0;
    for (let k = 1; k < keys; k++) {
      const i = base + k;
      const dt = keyS[k] - keyS[k - 1];
      model.raan[i] = model.raan[i - 1] + 0.5 * (model.raanRate[i] + model.raanRate[i - 1]) * dt;
      model.argp[i] = model.argp[i - 1] + 0.5 * (model.argpRate[i] + model.argpRate[i - 1]) * dt;
      model.m[i] = model.m[i - 1] + 0.5 * (model.mRate[i] + model.mRate[i - 1]) * dt;
    }
  });
  const pa = EARTH_RADIUS_KM + b.alt_km;
  const pinc = b.inclination_deg / DEG;
  model.parent = { a: pa, inc: pinc, raan0: b.parent_raan_deg / DEG, raanRate: secularRates(pa, 0, pinc)[0] };
  return model;
};

/** Keyframe just before t (s), as numpy searchsorted(side="right") - 1. */
const keyIndex = (keyS: Float64Array, t: number): number => {
  let k = 0;
  while (k + 1 < keyS.length && keyS[k + 1] <= t) k++;
  return Math.min(k, keyS.length - 2);
};

/** a (km), e, node, argument of perigee, mean anomaly (rad) of fragment j at t seconds. */
export const elementsAt = (model: CloudModel, j: number, t: number): [number, number, number, number, number] => {
  const { keyS, keys } = model;
  const base = j * keys;
  const last = keyS.length - 1;
  if (t >= keyS[last]) {
    const i = base + last;
    const extra = t - keyS[last];
    return [
      model.a[i],
      model.e[i],
      model.raan[i] + model.raanRate[i] * extra,
      model.argp[i] + model.argpRate[i] * extra,
      model.m[i] + model.mRate[i] * extra,
    ];
  }
  const k = keyIndex(keyS, t);
  const i = base + k;
  const span = keyS[k + 1] - keyS[k];
  const tau = Math.max(0, t - keyS[k]);
  const f = tau / span;
  const step = (vals: Float64Array, rates: Float64Array) =>
    vals[i] + rates[i] * tau + (0.5 * (rates[i + 1] - rates[i]) * tau * tau) / span;
  return [
    model.a[i] + f * (model.a[i + 1] - model.a[i]),
    model.e[i] + f * (model.e[i + 1] - model.e[i]),
    step(model.raan, model.raanRate),
    step(model.argp, model.argpRate),
    step(model.m, model.mRate),
  ];
};

/** Sub-satellite longitude, latitude (deg) and altitude (km). */
const position = (
  a: number,
  e: number,
  inc: number,
  raan: number,
  argp: number,
  m: number,
  gmst: number
): [number, number, number] => {
  let E = m;
  for (let it = 0; it < 8; it++) E -= (E - e * Math.sin(E) - m) / (1 - e * Math.cos(E));
  const nu = 2 * Math.atan2(Math.sqrt(1 + e) * Math.sin(E / 2), Math.sqrt(1 - e) * Math.cos(E / 2));
  const r = a * (1 - e * Math.cos(E));
  const u = argp + nu;
  const cu = Math.cos(u);
  const su = Math.sin(u);
  const ci = Math.cos(inc);
  const x = Math.cos(raan) * cu - Math.sin(raan) * su * ci;
  const y = Math.sin(raan) * cu + Math.cos(raan) * su * ci;
  const z = su * Math.sin(inc);
  const lat = Math.asin(Math.max(-1, Math.min(1, z))) * DEG;
  const lon = wrap180(Math.atan2(y, x) * DEG - gmst);
  return [lon, lat, r - EARTH_RADIUS_KM];
};

export interface CloudPoint {
  id: number;
  lon: number;
  lat: number;
  altKm: number;
  sizeCm: number;
}

/** Fragments still in orbit at tHours after the breakup, where they are. */
export const cloudPositions = (model: CloudModel, tHours: number): CloudPoint[] => {
  const t = tHours * 3600;
  const gmst = gmstDeg(model.epochMs + t * 1000);
  const out: CloudPoint[] = [];
  for (let j = 0; j < model.count; j++) {
    if (model.decayS[j] <= t) continue;
    const [a, e, raan, argp, m] = elementsAt(model, j, t);
    const [lon, lat, altKm] = position(a, e, model.inc[j], raan, argp, m, gmst);
    out.push({ id: model.ids[j], lon, lat, altKm: Math.max(altKm, 0), sizeCm: model.sizeCm[j] });
  }
  return out;
};

/** How many fragments are still up tHours after the breakup. */
export const inOrbitAt = (model: CloudModel, tHours: number): number => {
  const t = tHours * 3600;
  let n = 0;
  for (let j = 0; j < model.count; j++) if (model.decayS[j] > t) n++;
  return n;
};

export interface GabbardPoint {
  id: number;
  periodMin: number;
  apogeeKm: number;
  perigeeKm: number;
}

/** Period against apogee and perigee for the fragments in orbit at tHours. */
export const gabbard = (model: CloudModel, tHours: number): GabbardPoint[] => {
  const t = tHours * 3600;
  const out: GabbardPoint[] = [];
  for (let j = 0; j < model.count; j++) {
    if (model.decayS[j] <= t) continue;
    const [a, e] = elementsAt(model, j, t);
    out.push({
      id: model.ids[j],
      periodMin: (TWO_PI * Math.sqrt((a * a * a) / MU)) / 60,
      apogeeKm: a * (1 + e) - EARTH_RADIUS_KM,
      perigeeKm: a * (1 - e) - EARTH_RADIUS_KM,
    });
  }
  return out;
};

/** The parent's orbit at tHours, as [lon, lat, altKm] around the ring. */
export const parentRing = (model: CloudModel, tHours: number, steps = 180): [number, number, number][] => {
  const t = tHours * 3600;
  const gmst = gmstDeg(model.epochMs + t * 1000);
  const { a, inc, raan0, raanRate } = model.parent;
  const raan = raan0 + raanRate * t;
  const ring: [number, number, number][] = [];
  for (let s = 0; s <= steps; s++) {
    const [lon, lat, alt] = position(a, 0, inc, raan, 0, (s / steps) * TWO_PI, gmst);
    ring.push([lon, lat, alt]);
  }
  return ring;
};

/** Time scrubber: 0 is the breakup, then a log scale from a minute to a year. */
export const sliderToHours = (p: number): number => (p <= 0 ? 0 : (1 / 60) * (HORIZON_H * 60) ** Math.min(1, p));

export const hoursToSlider = (h: number): number =>
  h <= 0 ? 0 : Math.max(0, Math.min(1, Math.log(h * 60) / Math.log(HORIZON_H * 60)));

/** "T+0", "T+42 min", "T+5.2 h", "T+3.4 d" */
export const fmtSinceBreakup = (h: number): string => {
  if (h <= 0) return "T+0";
  if (h < 1) return `T+${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `T+${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
  const d = h / 24;
  return `T+${d < 10 ? d.toFixed(1) : Math.round(d)} d`;
};
