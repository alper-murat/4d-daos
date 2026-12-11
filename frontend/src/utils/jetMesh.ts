export interface SimpleMeshData {
  attributes: {
    POSITION: { value: Float32Array; size: number };
    NORMAL: { value: Float32Array; size: number };
  };
}

type Vec3 = [number, number, number];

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

/**
 * Procedural shaded 3D commercial jet mesh oriented for Deck.gl SimpleMeshLayer:
 *   +Y = Nose forward (maps to North at yaw=0)
 *   +X = Starboard wing (East at yaw=0)
 *   +Z = Up (vertical tail fin & dihedral wings for crisp 0-deg horizon silhouette)
 */
export function createJetMesh(): SimpleMeshData {
  const positions: number[] = [];
  const normals: number[] = [];

  const pushOrientedTri = (a: Vec3, b: Vec3, c: Vec3, outwardHint: Vec3) => {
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
      positions.push(v[0], v[1], v[2]);
      normals.push(unitN[0], unitN[1], unitN[2]);
    }
  };

  const pushOrientedQuad = (a: Vec3, b: Vec3, c: Vec3, d: Vec3, outwardHint: Vec3) => {
    pushOrientedTri(a, b, c, outwardHint);
    pushOrientedTri(a, c, d, outwardHint);
  };

  // Connect two convex 6-point fuselage cross-section rings centered at (0, y, zCenter)
  const connectRing = (front: Vec3[], back: Vec3[]) => {
    const n = front.length;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const midX = (front[i][0] + front[next][0] + back[i][0] + back[next][0]) * 0.25;
      const midZ = (front[i][2] + front[next][2] + back[i][2] + back[next][2]) * 0.25;
      pushOrientedQuad(front[i], front[next], back[next], back[i], [midX, 0, midZ]);
    }
  };

  const makeRing = (y: number, rx: number, zTop: number, zMidHi: number, zMidLo: number, zBot: number): Vec3[] => [
    [0, y, zTop],
    [rx, y, zMidHi],
    [rx, y, zMidLo],
    [0, y, zBot],
    [-rx, y, zMidLo],
    [-rx, y, zMidHi],
  ];

  // 1. Fuselage body + tapered nose & tailcone
  const noseTip: Vec3 = [0, 1.32, -0.02];
  const cockpitRing = makeRing(0.84, 0.12, 0.16, 0.08, -0.06, -0.12);
  const fwdRing = makeRing(0.45, 0.16, 0.23, 0.12, -0.09, -0.17);
  const aftRing = makeRing(-0.62, 0.15, 0.21, 0.10, -0.08, -0.15);
  const tailRing = makeRing(-1.12, 0.07, 0.14, 0.08, 0.0, -0.04);
  const tailTip: Vec3 = [0, -1.26, 0.06];

  // Nose cone cap
  for (let i = 0; i < cockpitRing.length; i++) {
    const next = (i + 1) % cockpitRing.length;
    const hint: Vec3 = [
      (cockpitRing[i][0] + cockpitRing[next][0]) * 0.5,
      0.6,
      (cockpitRing[i][2] + cockpitRing[next][2]) * 0.5,
    ];
    pushOrientedTri(noseTip, cockpitRing[i], cockpitRing[next], hint);
  }

  connectRing(cockpitRing, fwdRing);
  connectRing(fwdRing, aftRing);
  connectRing(aftRing, tailRing);

  // Tailcone cap
  for (let i = 0; i < tailRing.length; i++) {
    const next = (i + 1) % tailRing.length;
    const hint: Vec3 = [
      (tailRing[i][0] + tailRing[next][0]) * 0.5,
      -0.6,
      (tailRing[i][2] + tailRing[next][2]) * 0.5 - 0.04,
    ];
    pushOrientedTri(tailTip, tailRing[next], tailRing[i], hint);
  }

  // Helper to build a closed 3D airfoil slab between root quad and tip quad
  const addAirfoilHalf = (
    signX: number,
    rootLeadY: number,
    rootTrailY: number,
    rootX: number,
    rootZTop: number,
    rootZBot: number,
    tipLeadY: number,
    tipTrailY: number,
    tipX: number,
    tipZTop: number,
    tipZBot: number
  ) => {
    const rLT: Vec3 = [signX * rootX, rootLeadY, rootZTop];
    const rTT: Vec3 = [signX * rootX, rootTrailY, rootZTop];
    const rLB: Vec3 = [signX * rootX, rootLeadY, rootZBot];
    const rTB: Vec3 = [signX * rootX, rootTrailY, rootZBot];

    const tLT: Vec3 = [signX * tipX, tipLeadY, tipZTop];
    const tTT: Vec3 = [signX * tipX, tipTrailY, tipZTop];
    const tLB: Vec3 = [signX * tipX, tipLeadY, tipZBot];
    const tTB: Vec3 = [signX * tipX, tipTrailY, tipZBot];

    // Top surface
    pushOrientedQuad(rLT, tLT, tTT, rTT, [0, 0, 1]);
    // Bottom surface
    pushOrientedQuad(rLB, rTB, tTB, tLB, [0, 0, -1]);
    // Leading edge
    pushOrientedQuad(rLT, rLB, tLB, tLT, [0, 1, 0]);
    // Trailing edge
    pushOrientedQuad(rTT, tTT, tTB, rTB, [0, -1, 0]);
    // Wingtip cap
    pushOrientedQuad(tLT, tLB, tTB, tTT, [signX, 0, 0]);
  };

  // 2. Swept Main Wings (with subtle upward dihedral so visible from 0-deg horizon view)
  for (const s of [-1, 1]) {
    addAirfoilHalf(s, 0.30, -0.34, 0.13, 0.02, -0.05, -0.36, -0.58, 1.18, 0.11, 0.07);
    // Upturned winglets
    const wInLead: Vec3 = [s * 1.17, -0.36, 0.11];
    const wInTrail: Vec3 = [s * 1.17, -0.58, 0.11];
    const wOutLead: Vec3 = [s * 1.24, -0.46, 0.28];
    const wOutTrail: Vec3 = [s * 1.24, -0.62, 0.28];
    pushOrientedQuad(wInLead, wOutLead, wOutTrail, wInTrail, [-s, 0, 0.5]);
    pushOrientedQuad(wInLead, wInTrail, wOutTrail, wOutLead, [s, 0, -0.2]);
  }

  // 3. Horizontal Tailplane (elevators)
  for (const s of [-1, 1]) {
    addAirfoilHalf(s, -0.82, -1.12, 0.06, 0.11, 0.07, -1.04, -1.20, 0.48, 0.16, 0.13);
  }

  // 4. Tall Swept Vertical Tail Fin (+Z height for unmistakable horizon profile)
  const vBaseLeadR: Vec3 = [0.036, -0.60, 0.16];
  const vBaseLeadL: Vec3 = [-0.036, -0.60, 0.16];
  const vBaseTrailR: Vec3 = [0.028, -1.16, 0.10];
  const vBaseTrailL: Vec3 = [-0.028, -1.16, 0.10];

  const vTopLeadR: Vec3 = [0.016, -1.02, 0.78];
  const vTopLeadL: Vec3 = [-0.016, -1.02, 0.78];
  const vTopTrailR: Vec3 = [0.014, -1.28, 0.78];
  const vTopTrailL: Vec3 = [-0.014, -1.28, 0.78];

  // Starboard (+X) & Port (-X) fin faces
  pushOrientedQuad(vBaseLeadR, vTopLeadR, vTopTrailR, vBaseTrailR, [1, 0, 0]);
  pushOrientedQuad(vBaseLeadL, vBaseTrailL, vTopTrailL, vTopLeadL, [-1, 0, 0]);
  // Leading & trailing edges + top cap
  pushOrientedQuad(vBaseLeadL, vTopLeadL, vTopLeadR, vBaseLeadR, [0, 1, 0.4]);
  pushOrientedQuad(vBaseTrailR, vTopTrailR, vTopTrailL, vBaseTrailL, [0, -1, 0]);
  pushOrientedQuad(vTopLeadL, vTopTrailL, vTopTrailR, vTopLeadR, [0, 0, 1]);

  // 5. Twin Underwing Engine Nacelles
  for (const s of [-1, 1]) {
    const ex = s * 0.46;
    const r = 0.065;
    const fy = 0.16;
    const by = -0.14;
    const cz = -0.10;
    const frontPod: Vec3[] = [
      [ex, fy, cz + r],
      [ex + r, fy, cz],
      [ex, fy, cz - r],
      [ex - r, fy, cz],
    ];
    const backPod: Vec3[] = [
      [ex, by, cz + r * 0.85],
      [ex + r * 0.85, by, cz],
      [ex, by, cz - r * 0.85],
      [ex - r * 0.85, by, cz],
    ];
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) % 4;
      const hx = (frontPod[i][0] + frontPod[next][0]) * 0.5 - ex;
      const hz = (frontPod[i][2] + frontPod[next][2]) * 0.5 - cz;
      pushOrientedQuad(frontPod[i], frontPod[next], backPod[next], backPod[i], [hx, 0, hz]);
    }
    pushOrientedQuad(frontPod[0], frontPod[3], frontPod[2], frontPod[1], [0, 1, 0]);
    pushOrientedQuad(backPod[0], backPod[1], backPod[2], backPod[3], [0, -1, 0]);
  }

  return {
    attributes: {
      POSITION: { value: new Float32Array(positions), size: 3 },
      NORMAL: { value: new Float32Array(normals), size: 3 },
    },
  };
}

export const JET_MESH: SimpleMeshData = createJetMesh();
