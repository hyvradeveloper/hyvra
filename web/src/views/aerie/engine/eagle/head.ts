// The eagle's head, sculpted as a signed-distance field and meshed with surface nets: flat crown, heavy brow
// ridges over deep-set eyes, full cheeks, a deep hooked upper mandible over a lower mandible, fleshy cere.
// Body space: +Z forward, +Y up, +X left. Vertex attribute `aRegion` = 1 on the beak/cere, 0 on the head.
import {BufferAttribute, BufferGeometry, Vector3} from 'three';

type V3 = [number, number, number];
const len3 = (x: number, y: number, z: number) => Math.sqrt(x * x + y * y + z * z);
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);

function ellipsoid(px: number, py: number, pz: number, c: V3, r: V3) {
  const x = px - c[0], y = py - c[1], z = pz - c[2];
  const k0 = len3(x / r[0], y / r[1], z / r[2]);
  const k1 = len3(x / (r[0] * r[0]), y / (r[1] * r[1]), z / (r[2] * r[2]));
  return k1 > 0 ? (k0 * (k0 - 1)) / k1 : -Math.min(...r);
}
/** iq round cone between a (radius r1) and b (radius r2). */
function roundCone(px: number, py: number, pz: number, a: V3, b: V3, r1: number, r2: number) {
  const bx = b[0] - a[0], by = b[1] - a[1], bz = b[2] - a[2];
  const l2 = bx * bx + by * by + bz * bz;
  const rr = r1 - r2;
  const a2 = l2 - rr * rr;
  const il2 = 1 / l2;
  const qx = px - a[0], qy = py - a[1], qz = pz - a[2];
  const y = qx * bx + qy * by + qz * bz;
  const z = y - l2;
  const wx = qx * l2 - bx * y, wy = qy * l2 - by * y, wz = qz * l2 - bz * y;
  const x2 = wx * wx + wy * wy + wz * wz;
  const y2 = y * y * l2;
  const z2 = z * z * l2;
  const k = Math.sign(rr) * rr * rr * x2;
  if (Math.sign(z) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - r2;
  if (Math.sign(y) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - r1;
  return (Math.sqrt(x2 * a2 * il2) + y * rr) * il2 - r1;
}
const smin = (a: number, b: number, k: number) => {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return b + (a - b) * h - k * h * (1 - h);
};
const smax = (a: number, b: number, k: number) => -smin(-a, -b, k);

// upper mandible centre line (y, z, radius): deep at the cere, culmen arching to a sharp hook
const UPPER: [number, number, number][] = [
  [0.083, 0.431, 0.0232],
  [0.0855, 0.454, 0.0208],
  [0.0825, 0.476, 0.0172],
  [0.0742, 0.4945, 0.0128],
  [0.0605, 0.5065, 0.0086],
  [0.0455, 0.5095, 0.0052],
  [0.0335, 0.5035, 0.0022],
];
const LOWER: [number, number, number][] = [
  [0.0575, 0.43, 0.0162],
  [0.0538, 0.466, 0.0112],
  [0.0502, 0.488, 0.0058],
  [0.0488, 0.4955, 0.0028],
];
export const HEAD_EYE: {c: Vector3; r: number; dir: Vector3} = {c: new Vector3(0.0362, 0.0985, 0.3835), r: 0.0101, dir: new Vector3(0.62, 0.06, 0.78).normalize()};

function beakSdf(x: number, y: number, z: number) {
  // mandibles are laterally compressed: evaluate in a space stretched along x
  const cx = x / 0.74;
  let up = 1;
  for (let i = 0; i < UPPER.length - 1; i++) {
    const [ya, za, ra] = UPPER[i];
    const [yb, zb, rb] = UPPER[i + 1];
    up = Math.min(up, roundCone(cx, y, z, [0, ya, za], [0, yb, zb], ra, rb));
  }
  let lo = 1;
  for (let i = 0; i < LOWER.length - 1; i++) {
    const [ya, za, ra] = LOWER[i];
    const [yb, zb, rb] = LOWER[i + 1];
    lo = Math.min(lo, roundCone(cx, y, z, [0, ya, za], [0, yb, zb], ra, rb));
  }
  up *= 0.74;
  lo *= 0.74;
  // the gape: a thin slit between the mandibles toward the tip
  const gapeY = 0.0625 - 0.13 * (z - 0.43);
  const slit = Math.max(Math.abs(y - gapeY) - 0.0011, 0.436 - z);
  let b = smin(up, lo, 0.003);
  b = smax(b, -slit, 0.0012);
  const cere = ellipsoid(x, y, z, [0, 0.0885, 0.4275], [0.0215, 0.0235, 0.019]);
  return smin(b, cere, 0.008);
}

function skullSdf(x: number, y: number, z: number) {
  const ax = Math.abs(x);
  let d = ellipsoid(x, y, z, [0, 0.1, 0.322], [0.05, 0.047, 0.068]);
  d = smin(d, ellipsoid(x, y, z, [0, 0.088, 0.276], [0.054, 0.056, 0.058]), 0.02);
  d = smin(d, ellipsoid(ax, y, z, [0.026, 0.0745, 0.352], [0.03, 0.032, 0.043]), 0.016);
  d = smin(d, ellipsoid(ax, y, z, [0.028, 0.098, 0.372], [0.018, 0.022, 0.03]), 0.012); // temple around the eye
  d = smin(d, roundCone(ax, y, z, [0.032, 0.1215, 0.334], [0.0298, 0.1138, 0.4], 0.0136, 0.011), 0.011); // brow ridge
  d = smin(d, ellipsoid(x, y, z, [0, 0.0995, 0.392], [0.0295, 0.0325, 0.041]), 0.016);
  d = smin(d, ellipsoid(x, y, z, [0, 0.06, 0.352], [0.034, 0.027, 0.06]), 0.02);
  d = smin(d, roundCone(x, y, z, [0, 0.075, 0.218], [0, 0.085, 0.29], 0.056, 0.05), 0.02);
  // deep-set eye sockets under the brow
  const ec = HEAD_EYE.c;
  d = smax(d, -(len3(ax - ec.x, y - ec.y, z - ec.z) - HEAD_EYE.r * 1.06), 0.004);
  // flat crown
  d = smax(d, y - 0.1415, 0.012);
  return d;
}

export function headSdf(x: number, y: number, z: number) {
  return smin(skullSdf(x, y, z), beakSdf(x, y, z), 0.007);
}

/** Naive surface nets over [min,max] with cell size h. */
function surfaceNets(f: (x: number, y: number, z: number) => number, min: V3, max: V3, h: number) {
  const nx = Math.ceil((max[0] - min[0]) / h), ny = Math.ceil((max[1] - min[1]) / h), nz = Math.ceil((max[2] - min[2]) / h);
  const sx = nx + 1, sy = ny + 1;
  const vals = new Float32Array(sx * sy * (nz + 1));
  for (let k = 0; k <= nz; k++)
    for (let j = 0; j <= ny; j++)
      for (let i = 0; i <= nx; i++) vals[i + sx * (j + sy * k)] = f(min[0] + i * h, min[1] + j * h, min[2] + k * h);
  const cell = new Int32Array(nx * ny * nz).fill(-1);
  const pos: number[] = [];
  const C = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1],
  ];
  const E = [
    [0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  const v = new Float32Array(8);
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        let inside = 0;
        for (let c = 0; c < 8; c++) {
          v[c] = vals[i + C[c][0] + sx * (j + C[c][1] + sy * (k + C[c][2]))];
          if (v[c] < 0) inside++;
        }
        if (inside === 0 || inside === 8) continue;
        let ax = 0, ay = 0, az = 0, n = 0;
        for (const [a, b] of E) {
          if (v[a] < 0 === v[b] < 0) continue;
          const t = v[a] / (v[a] - v[b]);
          ax += C[a][0] + (C[b][0] - C[a][0]) * t;
          ay += C[a][1] + (C[b][1] - C[a][1]) * t;
          az += C[a][2] + (C[b][2] - C[a][2]) * t;
          n++;
        }
        cell[i + nx * (j + ny * k)] = pos.length / 3;
        pos.push(min[0] + (i + ax / n) * h, min[1] + (j + ay / n) * h, min[2] + (k + az / n) * h);
      }
  const idx: number[] = [];
  const cid = (i: number, j: number, k: number) => cell[i + nx * (j + ny * k)];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) idx.push(a, d, c, a, c, b);
    else idx.push(a, b, c, a, c, d);
  };
  for (let k = 0; k <= nz; k++)
    for (let j = 0; j <= ny; j++)
      for (let i = 0; i <= nx; i++) {
        const v0 = vals[i + sx * (j + sy * k)];
        const in0 = v0 < 0;
        if (i < nx && j > 0 && k > 0 && j < ny && k < nz && in0 !== vals[i + 1 + sx * (j + sy * k)] < 0)
          quad(cid(i, j - 1, k - 1), cid(i, j, k - 1), cid(i, j, k), cid(i, j - 1, k), !in0);
        if (j < ny && i > 0 && k > 0 && i < nx && k < nz && in0 !== vals[i + sx * (j + 1 + sy * k)] < 0)
          quad(cid(i - 1, j, k - 1), cid(i - 1, j, k), cid(i, j, k), cid(i, j, k - 1), !in0);
        if (k < nz && i > 0 && j > 0 && i < nx && j < ny && in0 !== vals[i + sx * (j + sy * (k + 1))] < 0)
          quad(cid(i - 1, j - 1, k), cid(i, j - 1, k), cid(i, j, k), cid(i - 1, j, k), !in0);
      }
  return {pos, idx};
}

const grad = (x: number, y: number, z: number, out: Vector3) => {
  const e = 0.0006;
  return out
    .set(headSdf(x + e, y, z) - headSdf(x - e, y, z), headSdf(x, y + e, z) - headSdf(x, y - e, z), headSdf(x, y, z + e) - headSdf(x, y, z - e))
    .normalize();
};

export type HeadMesh = {geometry: BufferGeometry; samples: {p: Vector3; n: Vector3; region: number}[]};

export function buildHead(): HeadMesh {
  const {pos, idx} = surfaceNets(headSdf, [-0.074, 0.008, 0.212], [0.074, 0.152, 0.522], 0.0028);
  const n = pos.length / 3;
  const nor = new Float32Array(n * 3);
  const region = new Float32Array(n);
  const g = new Vector3();
  const samples: HeadMesh['samples'] = [];
  for (let i = 0; i < n; i++) {
    let x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    // one Newton step onto the true surface
    grad(x, y, z, g);
    const d = headSdf(x, y, z);
    x -= g.x * d;
    y -= g.y * d;
    z -= g.z * d;
    pos[i * 3] = x;
    pos[i * 3 + 1] = y;
    pos[i * 3 + 2] = z;
    grad(x, y, z, g);
    nor.set([g.x, g.y, g.z], i * 3);
    const r = clamp(0.5 + (skullSdf(x, y, z) - beakSdf(x, y, z)) / 0.006, 0, 1);
    region[i] = r;
    samples.push({p: new Vector3(x, y, z), n: g.clone(), region: r});
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new BufferAttribute(nor, 3));
  geo.setAttribute('aRegion', new BufferAttribute(region, 1));
  geo.setAttribute('uv', new BufferAttribute(new Float32Array(n * 2), 2));
  geo.setIndex(idx);
  return {geometry: geo, samples};
}
