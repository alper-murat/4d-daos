// One colour per flight-level band, shared by the map, the charts and the legend.
//
// A single magenta ramp, light at the top band and darker towards the surface: aviation charts
// draw restricted airspace in magenta, and it stays clear of the flight-status colours (green
// clear, amber rerouted, red blocked by the static closure, blue other traffic) and of the red
// static closure itself, so a 4D band never reads as a flight state.

export type RGB = [number, number, number];
export type RGBA = [number, number, number, number];

export const BAND_ORDER = ["FL360_450", "FL280_360", "FL180_280", "SFC_180"] as const;

export const BAND_RGB: Record<string, RGB> = {
  FL360_450: [245, 208, 254], // fuchsia-200
  FL280_360: [240, 171, 252], // fuchsia-300
  FL180_280: [232, 121, 249], // fuchsia-400
  SFC_180: [192, 38, 211], // fuchsia-600: the darkest still clears 3:1 on the panels
};

const FALLBACK: RGB = BAND_RGB.SFC_180;

export function bandRgb(bandId: string): RGB {
  return BAND_RGB[bandId] ?? FALLBACK;
}

export function bandHex(bandId: string): string {
  return `#${bandRgb(bandId)
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;
}

/** Mix a colour towards white: t = 0 keeps it, t = 1 is white. */
function lighten([r, g, b]: RGB, t: number): RGB {
  return [Math.round(r + (255 - r) * t), Math.round(g + (255 - g) * t), Math.round(b + (255 - b) * t)];
}

export interface SliceVisualStyle {
  outerFill: RGBA;
  innerFill: RGBA;
  ceilingLine: RGBA;
  floorLine: RGBA;
  coreLine: RGBA;
  pillarLine: RGBA;
  groundRing: RGBA;
  groundFill: RGBA;
}

/** The fills and lines a band's 4D volume is drawn with. */
export function bandVolumeStyle(bandId: string): SliceVisualStyle {
  const c = bandRgb(bandId);
  const light = lighten(c, 0.45);
  const lightest = lighten(c, 0.8);
  // Glass, not paint: faint fills, so the debris, touchdowns and traffic inside stay readable, and
  // bright rims that carry each band's shape. The core (where the fragments are) is a shade denser
  // than the conformal margin round it.
  return {
    outerFill: [...c, 22],
    innerFill: [...light, 40],
    ceilingLine: [...light, 255],
    floorLine: [...c, 200],
    coreLine: [...lightest, 235],
    pillarLine: [...light, 165],
    groundRing: [...c, 145],
    groundFill: [...c, 24],
  };
}
