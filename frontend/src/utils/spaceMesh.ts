export interface ColoredMeshData {
  attributes: {
    POSITION: { value: Float32Array; size: number };
    NORMAL: { value: Float32Array; size: number };
    COLOR_0: { value: Float32Array; size: number };
  };
}

type Vec3 = [number, number, number];
type RGB = [number, number, number];

function hexRgb(hex: number): RGB {
  return [
    ((hex >> 16) & 255) / 255,
    ((hex >> 8) & 255) / 255,
    (hex & 255) / 255,
  ];
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function rotateVecX(v: Vec3, deg: number): Vec3 {
  if (deg === 0) return v;
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c];
}

function rotateVecY(v: Vec3, deg: number): Vec3 {
  if (deg === 0) return v;
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
}

class MeshBuilder {
  private positions: number[] = [];
  private normals: number[] = [];
  private colors: number[] = [];

  pushOrientedTri(a: Vec3, b: Vec3, c: Vec3, outwardHint: Vec3, rgb: RGB): void {
    let n = cross(sub(b, a), sub(c, a));
    let v1 = b;
    let v2 = c;
    if (dot(n, outwardHint) < 0) {
      v1 = c;
      v2 = b;
      n = [-n[0], -n[1], -n[2]];
    }
    const unitN = normalize(n);
    for (const v of [a, v1, v2]) {
      this.positions.push(v[0], v[1], v[2]);
      this.normals.push(unitN[0], unitN[1], unitN[2]);
      this.colors.push(rgb[0], rgb[1], rgb[2]);
    }
  }

  pushOrientedQuad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, outwardHint: Vec3, rgb: RGB): void {
    this.pushOrientedTri(a, b, c, outwardHint, rgb);
    this.pushOrientedTri(a, c, d, outwardHint, rgb);
  }

  addBox(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    rgb: RGB,
    tiltXDeg = 0,
    tiltYDeg = 0
  ): void {
    const hx = sx * 0.5;
    const hy = sy * 0.5;
    const hz = sz * 0.5;
    const xform = (vx: number, vy: number, vz: number): Vec3 => {
      const p1 = rotateVecX([vx, vy, vz], tiltXDeg);
      const p2 = rotateVecY(p1, tiltYDeg);
      return [cx + p2[0], cy + p2[1], cz + p2[2]];
    };
    const xformDir = (dx: number, dy: number, dz: number): Vec3 => {
      const d1 = rotateVecX([dx, dy, dz], tiltXDeg);
      return rotateVecY(d1, tiltYDeg);
    };

    const p000 = xform(-hx, -hy, -hz);
    const p100 = xform(hx, -hy, -hz);
    const p110 = xform(hx, hy, -hz);
    const p010 = xform(-hx, hy, -hz);
    const p001 = xform(-hx, -hy, hz);
    const p101 = xform(hx, -hy, hz);
    const p111 = xform(hx, hy, hz);
    const p011 = xform(-hx, hy, hz);

    this.pushOrientedQuad(p001, p101, p111, p011, xformDir(0, 0, 1), rgb);
    this.pushOrientedQuad(p000, p010, p110, p100, xformDir(0, 0, -1), rgb);
    this.pushOrientedQuad(p100, p110, p111, p101, xformDir(1, 0, 0), rgb);
    this.pushOrientedQuad(p000, p001, p011, p010, xformDir(-1, 0, 0), rgb);
    this.pushOrientedQuad(p010, p011, p111, p110, xformDir(0, 1, 0), rgb);
    this.pushOrientedQuad(p000, p100, p101, p001, xformDir(0, -1, 0), rgb);
  }

  addHexPrism(
    cx: number,
    cy: number,
    cz: number,
    r: number,
    len: number,
    axis: "x" | "y" | "z",
    rgb: RGB,
    capRgb: RGB = rgb
  ): void {
    const sides = 6;
    const h = len * 0.5;
    const ringA: Vec3[] = [];
    const ringB: Vec3[] = [];
    const normals: Vec3[] = [];

    for (let i = 0; i < sides; i++) {
      const ang = (i * Math.PI * 2) / sides;
      const c = Math.cos(ang) * r;
      const s = Math.sin(ang) * r;
      if (axis === "y") {
        ringA.push([cx + c, cy + h, cz + s]);
        ringB.push([cx + c, cy - h, cz + s]);
        normals.push([c, 0, s]);
      } else if (axis === "x") {
        ringA.push([cx + h, cy + c, cz + s]);
        ringB.push([cx - h, cy + c, cz + s]);
        normals.push([0, c, s]);
      } else {
        ringA.push([cx + c, cy + s, cz + h]);
        ringB.push([cx + c, cy + s, cz - h]);
        normals.push([c, s, 0]);
      }
    }

    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      const hint: Vec3 = [
        (normals[i][0] + normals[next][0]) * 0.5,
        (normals[i][1] + normals[next][1]) * 0.5,
        (normals[i][2] + normals[next][2]) * 0.5,
      ];
      this.pushOrientedQuad(ringA[i], ringA[next], ringB[next], ringB[i], hint, rgb);
    }

    const capDirA: Vec3 = axis === "y" ? [0, 1, 0] : axis === "x" ? [1, 0, 0] : [0, 0, 1];
    const capDirB: Vec3 = [-capDirA[0], -capDirA[1], -capDirA[2]];
    const centerA: Vec3 = [
      cx + capDirA[0] * h,
      cy + capDirA[1] * h,
      cz + capDirA[2] * h,
    ];
    const centerB: Vec3 = [
      cx + capDirB[0] * h,
      cy + capDirB[1] * h,
      cz + capDirB[2] * h,
    ];
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      this.pushOrientedTri(centerA, ringA[i], ringA[next], capDirA, capRgb);
      this.pushOrientedTri(centerB, ringB[next], ringB[i], capDirB, capRgb);
    }
  }

  addDish(cx: number, cy: number, cz: number, r: number, depth: number, rgb: RGB): void {
    const sides = 8;
    const apex: Vec3 = [cx, cy, cz];
    const rim: Vec3[] = [];
    for (let i = 0; i < sides; i++) {
      const ang = (i * Math.PI * 2) / sides;
      rim.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r, cz + depth]);
    }
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      this.pushOrientedTri(apex, rim[i], rim[next], [0, 0, 1], rgb);
      const midX = (rim[i][0] + rim[next][0]) * 0.5 - cx;
      const midY = (rim[i][1] + rim[next][1]) * 0.5 - cy;
      this.pushOrientedTri(apex, rim[next], rim[i], [midX, midY, -0.4], rgb);
    }
  }

  build(): ColoredMeshData {
    return {
      attributes: {
        POSITION: { value: new Float32Array(this.positions), size: 3 },
        NORMAL: { value: new Float32Array(this.normals), size: 3 },
        COLOR_0: { value: new Float32Array(this.colors), size: 3 },
      },
    };
  }
}

const C_ALUMINUM = hexRgb(0xb8c4d4);
const C_STEEL_DARK = hexRgb(0x64748b);
const C_WHITE_HAB = hexRgb(0xf1f5f9);
const C_SILVER_LAB = hexRgb(0xe2e8f0);
const C_DOCK_GRAY = hexRgb(0xcbd5e1);
const C_SOLAR_BLUE = hexRgb(0x1d68b8);
const C_SOLAR_BRIGHT = hexRgb(0x2575d0);
const C_SOLAR_GOLD = hexRgb(0xe0a428);
const C_COPPER_JOINT = hexRgb(0xc87f24);
const C_KAPTON_GOLD = hexRgb(0xe8a825);
const C_BRONZE_RING = hexRgb(0xb45309);
const C_CYAN_NODE = hexRgb(0x38bdf8);
const C_LASER_CYAN = hexRgb(0x22d3ee);
const C_RIM_SKY = hexRgb(0x7dd3fc);
const C_RADIATOR = hexRgb(0xf8fafc);
const C_DARK_APERTURE = hexRgb(0x0f172a);
const C_NADIR_DECK = hexRgb(0x334155);
const C_HEATSHIELD = hexRgb(0x1e293b);
const C_DEBRIS_AMBER = hexRgb(0xf59e0b);
const C_DEBRIS_ROSE = hexRgb(0xfb7185);

/**
 * Detailed 3D Space Station (ISS / Tiangong): truss spine, 8 tilted solar arrays
 * with gold collector masts & copper rotary joints, white pressurized modules,
 * cyan cupola, docked crew capsule, and twin thermal radiators.
 */
function createStationMesh(): ColoredMeshData {
  const m = new MeshBuilder();

  // Main Integrated Truss Spine along X
  m.addBox(0, 0, 0.04, 3.2, 0.11, 0.11, C_ALUMINUM);
  for (const bx of [-1.05, -0.5, 0, 0.5, 1.05]) {
    m.addBox(bx, 0, 0.04, 0.14, 0.16, 0.15, C_STEEL_DARK);
  }
  // Copper Alpha Solar Rotary Gimbal Joints
  for (const sx of [-1.18, 1.18]) {
    m.addHexPrism(sx, 0, 0.04, 0.08, 0.2, "x", C_COPPER_JOINT);
  }

  // 8 Photovoltaic Solar Array Wings (4 port, 4 starboard, tilted 18° for crisp 3D light)
  for (const xWing of [-1.48, -1.04, 1.04, 1.48]) {
    for (const signY of [-1, 1]) {
      const cy = signY * 0.72;
      m.addBox(xWing, cy, 0.04, 0.34, 1.18, 0.032, C_SOLAR_BLUE, 18);
      m.addBox(xWing, cy, 0.06, 0.045, 1.22, 0.045, C_SOLAR_GOLD, 18);
    }
  }

  // Twin Angled White Thermal Radiators behind Truss
  for (const rx of [-0.42, 0.42]) {
    m.addBox(rx, -0.42, 0.12, 0.24, 0.62, 0.028, C_RADIATOR, -22);
  }

  // Main Pressurized Habitat Spine (+Y forward)
  m.addHexPrism(0, 0.06, 0.16, 0.13, 1.38, "y", C_WHITE_HAB, C_DOCK_GRAY);
  // Transverse Lab Modules (Columbus & Kibo style)
  m.addHexPrism(0, 0.32, 0.16, 0.11, 0.88, "x", C_SILVER_LAB, C_DOCK_GRAY);
  // Central Harmony Docking Node + Cyan Cupola Viewport
  m.addBox(0, 0.24, 0.18, 0.28, 0.28, 0.28, C_DOCK_GRAY);
  m.addBox(0, 0.24, 0.34, 0.12, 0.12, 0.08, C_CYAN_NODE);
  // Docked Forward Crew Capsule & Dark Heatshield Base
  m.addHexPrism(0, 0.86, 0.16, 0.09, 0.24, "y", C_RADIATOR, C_HEATSHIELD);

  return m.build();
}

/**
 * Detailed 3D Flagship Satellite (Hubble / Sentinel-2A / NOAA-20):
 * Kapton gold-foil bus, silver telescope barrel with open aperture door,
 * twin tilted sapphire solar wings with metallic frames, and parabolic antenna dish.
 */
function createSatelliteMesh(): ColoredMeshData {
  const m = new MeshBuilder();

  // Kapton Gold-Foil Spacecraft Bus + Structural Ring
  m.addHexPrism(0, -0.14, 0, 0.24, 0.56, "y", C_KAPTON_GOLD, C_BRONZE_RING);
  m.addHexPrism(0, 0.14, 0, 0.26, 0.08, "y", C_BRONZE_RING);

  // Silver Optical Barrel + Dark Aperture Interior + Open Door Flap
  m.addHexPrism(0, 0.48, 0, 0.19, 0.64, "y", C_SILVER_LAB, C_DARK_APERTURE);
  m.addBox(0, 0.82, 0.19, 0.24, 0.22, 0.03, C_DOCK_GRAY, -42);

  // Support Boom + High-Gain Parabolic Dish + Cyan Feed Horn
  m.addBox(0, -0.08, 0.26, 0.06, 0.06, 0.24, C_DOCK_GRAY);
  m.addDish(0, -0.08, 0.38, 0.22, 0.09, C_RADIATOR);
  m.addBox(0, -0.08, 0.49, 0.04, 0.04, 0.08, C_CYAN_NODE);

  // Twin Tilted Sapphire Solar Wings + Silver Cross-Struts
  m.addHexPrism(0, 0.02, 0, 0.045, 2.95, "x", C_DOCK_GRAY);
  for (const sx of [-0.95, 0.95]) {
    m.addBox(sx, 0.02, 0, 1.18, 0.44, 0.032, C_SOLAR_BLUE, 24);
    m.addBox(sx, 0.02, 0.02, 1.2, 0.04, 0.038, C_DOCK_GRAY, 24);
  }

  return m.build();
}

/**
 * Sleek LEO Broadband Constellation Micro-Satellite:
 * Flat-pack silver chassis, dark nadir phased-array deck,
 * swept tilted single solar wing, and cyan optical laser crosslinks.
 */
function createConstellationMesh(): ColoredMeshData {
  const m = new MeshBuilder();

  m.addBox(0, 0, 0.04, 0.64, 0.42, 0.08, C_SILVER_LAB);
  m.addBox(0, 0, -0.02, 0.56, 0.36, 0.05, C_NADIR_DECK);
  // Swept Single Tilted Solar Wing
  m.addBox(0, -0.68, 0.18, 1.32, 0.84, 0.032, C_SOLAR_BRIGHT, 28);
  m.addBox(0, -1.09, 0.38, 1.32, 0.05, 0.04, C_RIM_SKY, 28);
  // Twin Optical Laser Crosslink Nodes
  m.addBox(-0.26, 0.22, 0.08, 0.09, 0.09, 0.09, C_LASER_CYAN);
  m.addBox(0.26, 0.22, 0.08, 0.09, 0.09, 0.09, C_LASER_CYAN);

  return m.build();
}

/**
 * Asymmetric Faceted Orbital Debris Fragment:
 * Torn titanium hull slab, scorched amber thermal foil, and hot crimson tracking shards.
 */
function createDebrisMesh(): ColoredMeshData {
  const m = new MeshBuilder();

  m.addBox(0, 0, 0, 0.85, 0.52, 0.09, C_DOCK_GRAY, 25, -18);
  m.addBox(0.22, 0.14, 0.1, 0.48, 0.26, 0.08, C_DEBRIS_AMBER, -34, 24);
  m.addBox(-0.24, -0.1, 0.08, 0.34, 0.38, 0.07, C_DEBRIS_ROSE, 42, 16);

  return m.build();
}

export const STATION_MESH: ColoredMeshData = createStationMesh();
export const SATELLITE_MESH: ColoredMeshData = createSatelliteMesh();
export const CONSTELLATION_MESH: ColoredMeshData = createConstellationMesh();
export const DEBRIS_MESH: ColoredMeshData = createDebrisMesh();
