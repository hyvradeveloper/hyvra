// Geometry for the eagle: one parametric feather grid (shaped per instance in the vertex shader), the body loft and
// tucked feet. The head + beak are sculpted separately as a signed-distance field (head.ts). Body space: +Z forward (head), +Y up, +X left.
import {BufferAttribute, BufferGeometry, Vector3} from 'three';

/** Unit feather grid: position.x = s (0 quill → 1 tip), position.y = w (-1 … 1 across the vanes). */
export function featherGrid(segS = 22, cols = [-1, -0.72, -0.4, -0.12, 0, 0.12, 0.4, 0.72, 1]) {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segS; i++) {
    const s = i / segS;
    for (const w of cols) pos.push(s, w, 0);
  }
  const C = cols.length;
  for (let i = 0; i < segS; i++)
    for (let j = 0; j < C - 1; j++) {
      const a = i * C + j, b = a + 1, c = a + C, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(idx);
  return g;
}

// ── body loft ── cross-section half-width a, half-height b, centre height c along z
type Sec = [number, number, number, number]; // z, a, b, c
const BODY: Sec[] = [
  [-0.33, 0.028, 0.022, 0.03],
  [-0.27, 0.05, 0.04, 0.025],
  [-0.2, 0.082, 0.066, 0.012],
  [-0.1, 0.118, 0.104, -0.012],
  [0.0, 0.134, 0.124, -0.012],
  [0.08, 0.128, 0.124, 0.0],
  [0.15, 0.102, 0.104, 0.025],
  [0.21, 0.074, 0.078, 0.05],
  [0.27, 0.06, 0.064, 0.066],
];
const SQUARE = 2.25; // superellipse exponent (slightly boxy, feathery)

function sec(table: Sec[], z: number) {
  if (z <= table[0][0]) return table[0];
  for (let i = 1; i < table.length; i++) {
    if (z <= table[i][0]) {
      const A = table[i - 1], B = table[i];
      let t = (z - A[0]) / (B[0] - A[0]);
      t = t * t * (3 - 2 * t);
      return [z, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t, A[3] + (B[3] - A[3]) * t] as Sec;
    }
  }
  return table[table.length - 1];
}
const se = (c: number) => Math.sign(c) * Math.pow(Math.abs(c), 2 / SQUARE);

/** Point on the body surface. th: 0 = left side, π/2 = top. (The head is an SDF — see head.ts.) */
export function surf(z: number, th: number, out = new Vector3()) {
  const [, a, b, c] = sec(BODY, z);
  const x = a * se(Math.cos(th));
  let y = c + b * se(Math.sin(th));
  {
    // keel: chest deeper below
    if (Math.sin(th) < 0) y += Math.sin(th) * 0.012 * Math.exp(-Math.pow((z - 0.02) / 0.12, 2));
  }
  return out.set(x, y, z);
}
export function surfNormal(z: number, th: number) {
  const p = surf(z, th);
  const pz = surf(z + 0.002, th).sub(p);
  const pt = surf(z, th + 0.01).sub(p);
  return new Vector3().crossVectors(pt, pz).normalize();
}

function loft(fn: (u: number, v: number) => Vector3, nu: number, nv: number, capStart = true, capEnd = true) {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= nu; i++)
    for (let j = 0; j <= nv; j++) {
      const p = fn(i / nu, j / nv);
      pos.push(p.x, p.y, p.z);
      uv.push(i / nu, j / nv);
    }
  const W = nv + 1;
  for (let i = 0; i < nu; i++)
    for (let j = 0; j < nv; j++) {
      const a = i * W + j, b = a + 1, c = a + W, d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  const addCap = (ring: number, flip: boolean) => {
    const centre = new Vector3();
    for (let j = 0; j < nv; j++) centre.add(new Vector3(pos[(ring * W + j) * 3], pos[(ring * W + j) * 3 + 1], pos[(ring * W + j) * 3 + 2]));
    centre.multiplyScalar(1 / nv);
    const ci = pos.length / 3;
    pos.push(centre.x, centre.y, centre.z);
    uv.push(ring === 0 ? 0 : 1, 0.5);
    for (let j = 0; j < nv; j++) {
      const a = ring * W + j, b = a + 1;
      if (flip) idx.push(ci, a, b);
      else idx.push(ci, b, a);
    }
  };
  if (capStart) addCap(0, true);
  if (capEnd) addCap(nu, false);
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

export function bodyGeometry() {
  return loft((u, v) => surf(-0.33 + u * 0.6, v * Math.PI * 2), 56, 40);
}
/** Tucked feet: four toes per foot, curled under the tail coverts. */
export function feetGeometry() {
  const geos: BufferGeometry[] = [];
  for (const side of [1, -1]) {
    const ankle = new Vector3(0.05 * side, -0.1, -0.1);
    const toes = [
      {dir: new Vector3(0.18 * side, -0.25, -1), len: 0.07},
      {dir: new Vector3(-0.05 * side, -0.3, -1), len: 0.075},
      {dir: new Vector3(0.4 * side, -0.2, -0.9), len: 0.06},
      {dir: new Vector3(-0.1 * side, -0.1, 1), len: 0.05}, // hallux points forward
    ];
    for (const toe of toes) {
      const d = toe.dir.clone().normalize();
      const curl = new Vector3(0, -1, 0);
      geos.push(
        loft(
          (u, v) => {
            const th = v * Math.PI * 2;
            const c = ankle.clone().addScaledVector(d, u * toe.len).addScaledVector(curl, u * u * 0.025);
            const r = (u < 0.75 ? 0.0085 : 0.0085 * (1 - (u - 0.75) / 0.25) + 0.0012) * (1 - 0.2 * u);
            const a = new Vector3().crossVectors(d, new Vector3(0, 1, 0)).normalize();
            const b = new Vector3().crossVectors(a, d).normalize();
            return c.addScaledVector(a, Math.cos(th) * r).addScaledVector(b, Math.sin(th) * r);
          },
          10,
          10,
        ),
      );
    }
  }
  return merge(geos);
}

export function merge(geos: BufferGeometry[]) {
  let n = 0;
  let m = 0;
  geos.forEach((g) => {
    n += g.attributes.position.count;
    m += g.index!.count;
  });
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const uv = new Float32Array(n * 2);
  const idx = new Uint32Array(m);
  let vo = 0;
  let io = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array as Float32Array, vo * 3);
    nor.set(g.attributes.normal.array as Float32Array, vo * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array as Float32Array, vo * 2);
    const gi = g.index!.array;
    for (let i = 0; i < gi.length; i++) idx[io + i] = gi[i] + vo;
    vo += g.attributes.position.count;
    io += gi.length;
  }
  const out = new BufferGeometry();
  out.setAttribute('position', new BufferAttribute(pos, 3));
  out.setAttribute('normal', new BufferAttribute(nor, 3));
  out.setAttribute('uv', new BufferAttribute(uv, 2));
  out.setIndex(new BufferAttribute(idx, 1));
  return out;
}
