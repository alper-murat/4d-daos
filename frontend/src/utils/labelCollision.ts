// Map labels that would overlap give way to the more important one. Each layer build (and the
// layers rebuild as the clock or the camera moves) projects every label to the screen, sizes its
// box from its text, font size, anchor, offset and padding, and keeps the labels in priority
// order, dropping any whose box lands on one already kept. A dropped label comes back as soon as
// the camera or the clock moves them apart.
//
// Done on the CPU, not with deck.gl's CollisionFilterExtension: that one tests each label at its
// anchor point, and most labels here sit beside their anchor (a pixel offset off a marker), so
// it hid them all.

import type { Viewport } from "@deck.gl/core";
import { TextLayer } from "@deck.gl/layers";

/** The overlay's viewport as of its last frame (it follows the terrain), or undefined before the
 * first one. MapboxOverlay keeps its Deck private; the deck.gl versions are pinned. */
export function overlayViewport(overlay: unknown): Viewport | undefined {
  try {
    return (overlay as { _deck?: { getViewports: () => Viewport[] } } | null)?._deck?.getViewports()[0];
  } catch {
    return undefined;
  }
}

/**
 * Labels stacked one above the other (top first) that crowd together on screen are pushed apart
 * to `gapPx`, round the stack's middle, through their pixel offsets
 */
export function spreadStack(
  stack: { position: [number, number, number]; pixelOffset: [number, number] }[],
  vp: Viewport | undefined,
  gapPx: number
): void {
  if (!vp || stack.length < 2) return;
  const ys = stack.map((l) => vp.project(l.position)[1]);
  if (!ys.every(Number.isFinite)) return;
  const want = [...ys];
  for (let i = 1; i < want.length; i++) want[i] = Math.max(want[i], want[i - 1] + gapPx);
  // Keep the stack centred where it was
  const shift = (ys.reduce((a, y) => a + y, 0) - want.reduce((a, y) => a + y, 0)) / ys.length;
  stack.forEach((l, i) => {
    l.pixelOffset = [l.pixelOffset[0], l.pixelOffset[1] + want[i] + shift - ys[i]];
  });
}

/**
 * Turns each label's vertical pixel offset (from spreadStack) into a real point, so a leader
 * drawn to its position meets it. Where the camera is pitched enough for height to show on
 * screen, the label is lifted (or lowered) in height. Looking (nearly) straight down, height
 * barely moves a label, and a label lowered below the ground can't be: those move across the
 * ground instead, at their own height, to the point under where the offset put them.
 */
export function liftStack(
  stack: { position: [number, number, number]; pixelOffset: [number, number] }[],
  vp: Viewport | undefined,
  // Measured on deck's viewport: at zoom 5.7 a km of drawn height moves a label 0.57 px at the
  // usual 48 deg pitch, 0.15 px at 10 deg, 0.05 px at 3 deg and 0.009 px looking straight down
  minPxPerKm = 0.1
): void {
  if (!vp) return;
  for (const l of stack) {
    const dy = l.pixelOffset[1];
    if (Math.abs(dy) < 0.5) continue;
    const [lon, lat, z0] = l.position;
    const yAt = (z: number) => vp.project([lon, lat, z])[1];
    const [x0, y0] = vp.project(l.position);
    const want = y0 + dy;
    let z = z0;
    // Two Newton steps: the projection is close to linear in height over a label's spacing
    for (let i = 0; i < 2; i++) {
      const y = yAt(z);
      const pxPerM = (yAt(z + 1000) - y) / 1000;
      if (!Number.isFinite(pxPerM) || Math.abs(pxPerM) * 1000 < minPxPerKm) {
        z = NaN;
        break;
      }
      z += (want - y) / pxPerM;
    }
    if (Number.isFinite(z) && z >= 0) {
      l.position = [lon, lat, z];
      l.pixelOffset = [l.pixelOffset[0], 0];
      continue;
    }
    // Across the ground instead, kept only if it lands where the offset put the label
    const p = vp.unproject([x0, want], { targetZ: z0 });
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const back = vp.project([p[0], p[1], z0]);
    if (!(Math.abs(back[0] - x0) < 1 && Math.abs(back[1] - want) < 1)) continue;
    l.position = [p[0], p[1], z0];
    l.pixelOffset = [l.pixelOffset[0], 0];
  }
}

/** Higher shows first */
export const LABEL_PRIORITY = {
  breakup: 1000,
  selectedFlight: 980,
  engines: 950,
  nearMiss: 900,
  hazardArea: 850,
  reopened: 800,
  bandLadder: 760,
  faaZone: 700,
  footprint: 650,
  reentryWindow: 640,
  trackedWindow: 630,
  heldFlight: 560,
  flight: 520,
  filedGhost: 450,
  ascent: 420,
  staticOutline: 360,
  sensor: 300,
  wind: 100,
} as const;

type Priority<D> = number | ((d: D) => number);

/**
 * Props that enter a TextLayer in the declutter. `marginPx` is the room kept round its labels:
 * negative lets tightly stacked labels (the band ladder) touch without hiding each other.
 */
export function labelCollision<D>(priority: Priority<D>, marginPx = 2) {
  return { labelPriority: priority, labelMarginPx: marginPx };
}

type Acc<T> = T | ((d: unknown, info: { index: number; data: unknown; target: unknown[] }) => T);

interface LabelProps {
  id: string;
  data: unknown;
  labelPriority?: Priority<unknown>;
  labelMarginPx?: number;
  getPosition: Acc<number[]>;
  getText: Acc<string>;
  getSize: Acc<number>;
  getTextAnchor: Acc<string>;
  getAlignmentBaseline: Acc<string>;
  getPixelOffset: Acc<readonly number[]>;
  sizeScale: number;
  lineHeight: number;
  background: boolean;
  backgroundPadding: readonly number[];
  fontFamily: string;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface Candidate {
  layer: number;
  index: number;
  priority: number;
  box: Box;
}

function read<T>(acc: Acc<T>, d: unknown, index: number, data: unknown): T {
  return typeof acc === "function"
    ? (acc as (d: unknown, info: { index: number; data: unknown; target: unknown[] }) => T)(d, {
        index,
        data,
        target: [],
      })
    : acc;
}

/** Where a label's box falls on screen, in CSS pixels, or null when it is off screen */
function labelBox(p: LabelProps, d: unknown, i: number, vp: Viewport): Box | null {
  const pos = read(p.getPosition, d, i, p.data);
  const [ax, ay] = vp.project([pos[0], pos[1], pos[2] ?? 0]);
  if (!Number.isFinite(ax) || !Number.isFinite(ay)) return null;
  const text = String(read(p.getText, d, i, p.data) ?? "");
  if (!text) return null;
  const size = read(p.getSize, d, i, p.data) * (p.sizeScale ?? 1);
  const lines = text.split("\n");
  // deck.gl's atlas: about 0.6 em a character for these fonts (mono exactly; Inter caps close)
  const w = Math.max(...lines.map((l) => l.length)) * size * 0.6;
  const h = lines.length * size * (p.lineHeight ?? 1);
  const [ox, oy] = read(p.getPixelOffset, d, i, p.data) ?? [0, 0];
  const anchor = read(p.getTextAnchor, d, i, p.data) ?? "middle";
  const baseline = read(p.getAlignmentBaseline, d, i, p.data) ?? "center";
  const x0 = ax + ox - (anchor === "middle" ? w / 2 : anchor === "end" ? w : 0);
  const y0 = ay + oy - (baseline === "center" ? h / 2 : baseline === "bottom" ? h : 0);
  const pad = p.background ? p.backgroundPadding ?? [0, 0] : [0, 0];
  const [pl, pt, pr, pb] = pad.length === 4 ? pad : [pad[0], pad[1], pad[0], pad[1]];
  const m = p.labelMarginPx ?? 2;
  const box = { x0: x0 - pl - m, y0: y0 - pt - m, x1: x0 + w + pr + m, y1: y0 + h + pb + m };
  const { width, height } = vp;
  if (box.x1 < 0 || box.y1 < 0 || box.x0 > width || box.y0 > height) return null;
  return box;
}

const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/**
 * The layers, with each decluttered TextLayer's data cut to the labels that win their place.
 * Without a viewport (before the first frame) the layers come back unchanged.
 */
export function declutterLabels(layers: unknown[], vp: Viewport | undefined): unknown[] {
  if (!vp) return layers;
  const candidates: Candidate[] = [];
  const textLayers = new Map<number, { layer: TextLayer; items: unknown[] }>();
  layers.forEach((l, li) => {
    if (!(l instanceof TextLayer)) return;
    const p = l.props as unknown as LabelProps;
    if (p.labelPriority === undefined || !Array.isArray(p.data)) return;
    textLayers.set(li, { layer: l, items: p.data });
    p.data.forEach((d, i) => {
      const box = labelBox(p, d, i, vp);
      if (!box) return;
      const pr = typeof p.labelPriority === "function" ? p.labelPriority(d) : (p.labelPriority as number);
      candidates.push({ layer: li, index: i, priority: pr, box });
    });
  });
  if (candidates.length === 0) return layers;

  // Highest priority first; ties keep the layer's own order
  candidates.sort((a, b) => b.priority - a.priority || a.layer - b.layer || a.index - b.index);
  const kept: Box[] = [];
  const hidden = new Map<number, Set<number>>();
  for (const c of candidates) {
    if (kept.some((k) => overlaps(k, c.box))) {
      if (!hidden.has(c.layer)) hidden.set(c.layer, new Set());
      hidden.get(c.layer)!.add(c.index);
    } else {
      kept.push(c.box);
    }
  }
  if (hidden.size === 0) return layers;
  return layers.map((l, li) => {
    const drop = hidden.get(li);
    const t = textLayers.get(li);
    if (!drop || !t) return l;
    return t.layer.clone({ data: t.items.filter((_, i) => !drop.has(i)) });
  });
}

/**
 * Every TextLayer after every other layer, each group keeping its own order: no smoke, glow or
 * trail drawn later in the scene can cover a label
 */
export function labelsOnTop(layers: unknown[]): unknown[] {
  return [...layers.filter((l) => !(l instanceof TextLayer)), ...layers.filter((l) => l instanceof TextLayer)];
}
