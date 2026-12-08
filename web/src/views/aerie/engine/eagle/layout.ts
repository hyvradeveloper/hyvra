// Feather tracts. Every feather is one instance of the shared grid; this file decides where each sits, which bone
// carries it, how it is shaped, and recomputes its world matrix from the rig every frame.
import {Matrix4, Quaternion, Vector3} from 'three';
import {blendFrame, type Frame, L_FORE, L_HAND, L_HUM, NECK_PIVOT, type RigOut, TAIL_BASE} from './rig';
import {surf, surfNormal} from './geometry';
import {HEAD_EYE, type HeadMesh} from './head';

// kind: 0 primary, 1 secondary/tertial, 2 covert, 3 body contour, 4 tail, 5 head, 6 alula, 7 scapular
export type Spec = {
  side: 1 | -1 | 0; // wing side (0 = body/head/tail, already placed in body space)
  bone: 'hum' | 'fore' | 'hand' | 'arm' | 'body' | 'head' | 'tail' | 'scap';
  p: number; // param along the bone (arm: 0 shoulder → 1 wrist)
  off: [number, number, number]; // offset in the bone frame: (span, up, forward)
  theta: number; // in-plane angle from straight back (0) toward span-out (π/2)
  tilt: number; // lift out of the plane
  ventral?: boolean;
  // shape
  len: number;
  width: number;
  camber: number;
  asym: number;
  emarg: number;
  round: number;
  cls: number; // 0 body glass, 1 white (bald-eagle head/tail)
  kind: number;
  flutter: number;
  bendK: number; // share of the aero bend
  // static placement for body-space feathers
  pos?: Vector3;
  dir?: Vector3;
  nrm?: Vector3;
  fanIndex?: number;
};

const rnd = (() => {
  let s = 1234567;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
})();

function wingTract(side: 1 | -1): Spec[] {
  const out: Spec[] = [];
  const base = {side, ventral: false, camber: 0.12, asym: 0, emarg: 0, round: 0.5, cls: 0, flutter: 0.2, bendK: 0, tilt: 0};
  // primaries: p1 inner … p10 outer, emarginated "fingers"
  const pl = [0.43, 0.455, 0.48, 0.51, 0.54, 0.565, 0.575, 0.565, 0.53, 0.47];
  for (let j = 1; j <= 10; j++) {
    const k = (j - 1) / 9;
    out.push({...base, bone: 'hand', p: 0.08 + 0.9 * k, off: [0, 0.0022 * (10 - j), -0.004], theta: 0.3 + (1.47 - 0.3) * Math.pow(k, 1.12), tilt: 0.01 + 0.025 * k, len: pl[j - 1] * 1.04, width: j <= 4 ? 0.064 : 0.058, camber: 0.1, asym: 0.65, emarg: j >= 5 ? 0.5 + 0.05 * (j - 5) : 0, round: 0.25, kind: 0, flutter: 0.55 + 0.4 * k, bendK: 0.7 + 0.5 * k});
  }
  // secondaries along the forearm (s1 by the wrist → s14 by the elbow)
  for (let i = 1; i <= 14; i++) {
    const k = (i - 1) / 13;
    out.push({...base, bone: 'fore', p: 0.97 - 0.94 * k, off: [0, 0.0018 * i, -0.006], theta: 0.2 - 0.26 * k, tilt: 0.0, len: 0.37 + 0.018 * Math.sin(Math.PI * k), width: 0.076, camber: 0.1, asym: 0.28, round: 0.85, kind: 1, flutter: 0.25, bendK: 0.6});
  }
  // tertials on the humerus
  for (let i = 0; i < 4; i++) {
    out.push({...base, bone: 'hum', p: 0.88 - 0.17 * i, off: [0, 0.028 + 0.004 * i, -0.004], theta: -0.12 - 0.06 * i, len: 0.3 - 0.026 * i, width: 0.07, camber: 0.12, asym: 0.1, round: 0.9, kind: 1, flutter: 0.15, bendK: 0.3});
  }
  // alula (bastard wing) on the wrist's leading edge
  for (let i = 0; i < 3; i++) {
    out.push({...base, bone: 'hand', p: 0.02 + 0.05 * i, off: [0, 0.022 + 0.003 * i, 0.03 - 0.004 * i], theta: 1.95 - 0.08 * i, tilt: 0.05, len: 0.075 + 0.015 * i, width: 0.026, camber: 0.08, asym: 0.5, round: 0.3, kind: 6, flutter: 0.3, bendK: 0});
  }
  // greater coverts over the secondaries + primary coverts over the primaries
  for (let i = 1; i <= 14; i++) {
    const k = (i - 1) / 13;
    out.push({...base, bone: 'fore', p: 0.96 - 0.94 * k, off: [0, 0.018 + 0.0012 * i, 0.022], theta: 0.18 - 0.22 * k, tilt: 0.04, len: 0.165, width: 0.06, camber: 0.18, round: 0.9, kind: 2, flutter: 0.1, bendK: 0.15});
  }
  for (let j = 1; j <= 10; j++) {
    const k = (j - 1) / 9;
    out.push({...base, bone: 'hand', p: 0.07 + 0.82 * k, off: [0, 0.016 + 0.0015 * (10 - j), 0.012], theta: 0.35 + 1.0 * Math.pow(k, 1.1), tilt: 0.05, len: 0.15 - 0.02 * k, width: 0.046, camber: 0.18, round: 0.7, kind: 2, flutter: 0.1, bendK: 0.1});
  }
  // median coverts
  for (let i = 0; i < 15; i++) {
    const k = i / 14;
    out.push({...base, bone: 'arm', p: 0.36 + 0.62 * k, off: [0, 0.024, 0.046], theta: 0.12, tilt: 0.06, len: 0.1, width: 0.047, camber: 0.2, round: 0.95, kind: 2, flutter: 0.05, bendK: 0});
  }
  // lesser coverts (two rows) + marginal coverts on the leading edge
  for (let r = 0; r < 2; r++)
    for (let i = 0; i < 17; i++) {
      const k = (i + 0.5 * r) / 16.5;
      out.push({...base, bone: 'arm', p: 0.02 + 0.96 * k, off: [0, 0.029 + 0.004 * r, 0.066 + 0.013 * r], theta: 0.15, tilt: 0.07, len: 0.068 - 0.008 * r, width: 0.038, camber: 0.22, round: 1, kind: 2, flutter: 0.03, bendK: 0});
    }
  for (let i = 0; i < 20; i++) {
    const k = i / 19;
    out.push({...base, bone: 'arm', p: 0.01 + 0.98 * k, off: [0, 0.016, 0.088], theta: 0.1, tilt: -0.25, len: 0.05, width: 0.032, camber: 0.25, round: 1, kind: 2, flutter: 0.02, bendK: 0});
  }
  // underwing coverts (ventral) – two rows across the arm
  for (let r = 0; r < 2; r++)
    for (let i = 0; i < 16; i++) {
      const k = (i + 0.5 * r) / 15.5;
      out.push({...base, bone: 'arm', p: 0.05 + 0.92 * k, off: [0, -0.012 - 0.003 * r, 0.02 + 0.035 * r], theta: 0.12, tilt: -0.04, ventral: true, len: 0.17 - 0.06 * r, width: 0.058, camber: 0.15, round: 0.9, kind: 2, flutter: 0.05, bendK: 0.1});
    }
  // under primary coverts
  for (let j = 1; j <= 8; j++) {
    const k = (j - 1) / 7;
    out.push({...base, bone: 'hand', p: 0.08 + 0.8 * k, off: [0, -0.01, 0.01], theta: 0.4 + 0.9 * k, tilt: -0.03, ventral: true, len: 0.14, width: 0.045, camber: 0.14, round: 0.8, kind: 2, flutter: 0.05, bendK: 0.1});
  }
  // scapulars on the back, bridging body and wing root
  for (let r = 0; r < 2; r++)
    for (let i = 0; i < 6; i++) {
      const k = i / 5;
      out.push({...base, bone: 'scap', p: k, off: [0.02 + 0.07 * k, 0.088 - 0.012 * k + 0.006 * r, 0.095 - 0.04 * k - 0.05 * r], theta: 0, tilt: 0.05, len: 0.2 + 0.03 * r - 0.02 * k, width: 0.062, camber: 0.18, round: 0.9, kind: 7, flutter: 0.05, bendK: 0});
    }
  return out;
}

function bodyTract(head?: HeadMesh['samples']): Spec[] {
  const out: Spec[] = [];
  const base = {side: 0 as const, theta: 0, tilt: 0.12, off: [0, 0, 0] as [number, number, number], p: 0, camber: 0.24, asym: 0, emarg: 0, round: 1, flutter: 0.02, bendK: 0};
  // body contour feathers in staggered rows, tips pointing back
  const rows = 17;
  for (let r = 0; r < rows; r++) {
    const z = 0.255 - (r / (rows - 1)) * 0.53;
    const around = r < 3 ? 16 : 22;
    for (let i = 0; i < around; i++) {
      const th = ((i + (r % 2) * 0.5) / around) * Math.PI * 2 + (rnd() - 0.5) * 0.08;
      const p = surf(z, th);
      const n = surfNormal(z, th);
      const back = surf(z - 0.02, th).sub(p).normalize();
      const sinT = Math.sin(th);
      const belly = sinT < -0.2 ? 1 : 0;
      const white = z > 0.17 ? 1 : 0;
      out.push({...base, bone: 'body', pos: p.addScaledVector(n, -0.004), dir: back, nrm: n, len: (0.08 + 0.05 * belly + 0.015 * rnd()) * (z > 0.17 ? 0.75 : 1), width: 0.042 + 0.018 * belly, cls: white, kind: 3, tilt: 0.1 + 0.08 * belly});
    }
  }
  // feathered "trousers"
  for (const sx of [1, -1])
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const pos = new Vector3(0.056 * sx + Math.cos(a) * 0.024, -0.085 + Math.sin(a) * 0.02, -0.03 - 0.02 * (i % 3));
      out.push({...base, bone: 'body', pos, dir: new Vector3(0.1 * sx, -0.55, -1).normalize(), nrm: new Vector3(Math.cos(a) * sx * 0.3 + 0.2 * sx, -0.4, 0.2).normalize(), len: 0.095 + 0.02 * rnd(), width: 0.04, cls: 0, kind: 3, tilt: 0.15});
    }
  // head + nape (white crystal) — scattered over the sculpted SDF head, flowing back from the face
  if (head) {
    const R = 0.0094;
    const grid = new Map<string, Vector3[]>();
    const key = (v: Vector3) => `${Math.floor(v.x / R)},${Math.floor(v.y / R)},${Math.floor(v.z / R)}`;
    const near = (v: Vector3) => {
      const cx = Math.floor(v.x / R), cy = Math.floor(v.y / R), cz = Math.floor(v.z / R);
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (const q of grid.get(`${cx + a},${cy + b},${cz + c}`) ?? []) if (q.distanceTo(v) < R) return true;
      return false;
    };
    const order = head.map((_, i) => i).sort(() => rnd() - 0.5);
    const flow = new Vector3();
    for (const i of order) {
      const {p, n, region} = head[i];
      if (region > 0.12 || p.z > 0.404 || p.y < 0.03) continue;
      const ex = Math.abs(p.x) - HEAD_EYE.c.x, ey = p.y - HEAD_EYE.c.y, ez = p.z - HEAD_EYE.c.z;
      if (Math.hypot(ex, ey, ez) < 0.0185) continue;
      if (near(p)) continue;
      flow.set(0, -0.2, -1);
      const dir = flow.clone().addScaledVector(n, -flow.dot(n));
      if (dir.lengthSq() < 1e-4) continue;
      dir.normalize();
      const k = key(p);
      grid.set(k, [...(grid.get(k) ?? []), p]);
      const nape = p.z < 0.3 ? 1 : 0;
      const t = Math.min(1, Math.max(0, (0.4 - p.z) / 0.11));
      const len = nape ? 0.048 + 0.022 * rnd() : 0.014 + 0.022 * t + 0.004 * rnd();
      out.push({...base, bone: 'head', pos: p.clone().addScaledVector(n, -0.0012), dir, nrm: n.clone(), len, width: nape ? 0.011 : len * 0.5, cls: 1, kind: 5, tilt: 0.08 + 0.06 * rnd(), camber: 0.3, round: nape ? 0.25 : 0.95});
    }
  }
  // tail: 12 rectrices + upper and under tail coverts (white)
  for (let i = 0; i < 12; i++) {
    const c = (i - 5.5) / 5.5;
    out.push({...base, bone: 'tail', fanIndex: c, off: [c * 0.03, 0.002 * (6 - Math.abs(i - 5.5)), 0], len: 0.35 - 0.035 * c * c, width: 0.068, camber: 0.08, cls: 1, kind: 4, flutter: 0.2, bendK: 0.3, asym: 0.15 * Math.abs(c), round: 0.95, tilt: 0});
  }
  for (let i = 0; i < 9; i++) {
    const c = (i - 4) / 4;
    out.push({...base, bone: 'tail', fanIndex: c * 0.7, off: [c * 0.03, 0.02, 0.04], len: 0.19, width: 0.058, camber: 0.2, cls: 1, kind: 2, round: 1, tilt: 0.05});
    out.push({...base, bone: 'tail', fanIndex: c * 0.7, off: [c * 0.03, -0.018, 0.035], len: 0.17, width: 0.055, camber: 0.2, cls: 1, kind: 2, round: 1, tilt: -0.05, ventral: true} as Spec);
  }
  return out;
}

export function buildSpecs(head?: HeadMesh['samples']): Spec[] {
  return [...wingTract(1), ...wingTract(-1), ...bodyTract(head)];
}

/** Per-instance static attributes. */
export function staticAttributes(specs: Spec[]) {
  const shape = new Float32Array(specs.length * 4);
  const params = new Float32Array(specs.length * 4);
  const misc = new Float32Array(specs.length * 4);
  specs.forEach((s, i) => {
    shape.set([s.len, s.width, s.camber, s.asym], i * 4);
    params.set([s.emarg, s.round, rnd(), s.cls], i * 4);
    misc.set([s.side === -1 ? -1 : 1, s.kind, s.flutter, rnd()], i * 4);
  });
  return {shape, params, misc};
}

// ── per-frame placement ──
const _m = new Matrix4();
const _x = new Vector3();
const _y = new Vector3();
const _z = new Vector3();
const _p = new Vector3();
const _d = new Vector3();
const _n = new Vector3();
const _q = new Quaternion();
const _tmp = new Vector3();

function armFrame(w: RigOut['wing'], q: number): Frame {
  // shoulder→elbow is the first ~42% of the arm, elbow→wrist the rest
  const split = L_HUM / (L_HUM + L_FORE);
  if (q < split) {
    const t = q / split;
    const f = blendFrame(w.hum, w.fore, t * 0.35);
    f.o = w.hum.o.clone().addScaledVector(w.hum.s, L_HUM * t);
    return f;
  }
  const t = (q - split) / (1 - split);
  const f = blendFrame(w.hum, w.fore, 0.35 + 0.65 * Math.min(1, t * 1.5));
  f.o = w.fore.o.clone().addScaledVector(w.fore.s, L_FORE * t);
  return f;
}

/**
 * Fill `matrices` (body-space feather frames, columns = length dir, dorsal normal, width) and the dynamic bend array.
 * Body → world happens on the GPU through the mesh's modelMatrix.
 */
export function placeFeathers(specs: Spec[], rig: RigOut, headM: Matrix4, matrices: Float32Array, bend: Float32Array) {
  const w = rig.wing;
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    let bendAmt = 0;
    if (s.side !== 0 || s.bone === 'scap') {
      // ── wing feather in canonical left space ──
      let fr: Frame;
      if (s.bone === 'hum') fr = {...w.hum, o: w.hum.o.clone().addScaledVector(w.hum.s, L_HUM * s.p)};
      else if (s.bone === 'fore') fr = {...w.fore, o: w.fore.o.clone().addScaledVector(w.fore.s, L_FORE * s.p)};
      else if (s.bone === 'hand') fr = {...w.hand, o: w.hand.o.clone().addScaledVector(w.hand.s, L_HAND * s.p)};
      else if (s.bone === 'arm') fr = armFrame(w, s.p);
      else {
        // scapular: body-fixed origin, direction pulled 35% toward the humerus' trailing edge
        const back = _tmp.set(0, 0, -1).lerp(w.hum.f.clone().negate(), 0.3).normalize();
        _p.set(...s.off);
        _d.copy(back).addScaledVector(w.hum.s, 0.12).normalize();
        _n.set(0, 1, 0).lerp(w.hum.n, 0.3).normalize();
        bendAmt = 0;
        writeFrame(i, s.side === -1 ? -1 : 1, matrices);
        bend[i * 2] = bendAmt;
        bend[i * 2 + 1] = 0;
        continue;
      }
      _p.copy(fr.o).addScaledVector(fr.s, s.off[0]).addScaledVector(fr.n, s.off[1]).addScaledVector(fr.f, s.off[2]);
      let theta = s.theta;
      if (s.kind === 0 || (s.bone === 'hand' && s.kind === 2)) theta = 0.3 + (theta - 0.3) * w.spread;
      // direction: from straight back (-f) toward span (s) by theta, then lifted by tilt
      _d.copy(fr.f).multiplyScalar(-Math.cos(theta)).addScaledVector(fr.s, Math.sin(theta)).addScaledVector(fr.n, s.tilt).normalize();
      _n.copy(fr.n);
      if (s.ventral) _n.negate();
      bendAmt = s.kind === 0 ? w.bendPrim * s.bendK : s.kind === 1 ? w.bendSec * s.bendK : w.bendSec * s.bendK * 0.5;
      if (s.ventral) bendAmt = -bendAmt;
      writeFrame(i, s.side, matrices);
    } else if (s.bone === 'tail') {
      const half = 0.12 + 0.62 * rig.tailSpread;
      const a = (s.fanIndex ?? 0) * half;
      const pitch = rig.tailPitch;
      _d.set(Math.sin(a), Math.sin(pitch), -Math.cos(a)).normalize();
      _n.set(0, 1, 0).addScaledVector(_d, -_d.y).normalize();
      if (s.ventral) _n.negate();
      _p.copy(TAIL_BASE).add(_tmp.set(...s.off));
      bendAmt = s.bendK * 0.05;
      writeFrame(i, 1, matrices);
    } else {
      _p.copy(s.pos!);
      _d.copy(s.dir!);
      _n.copy(s.nrm!);
      // lift the feather off the surface by its tilt
      _d.addScaledVector(_n, s.tilt).normalize();
      _n.addScaledVector(_d, -_n.dot(_d)).normalize();
      if (s.bone === 'head') {
        _p.applyMatrix4(headM);
        _d.transformDirection(headM);
        _n.transformDirection(headM);
      }
      writeFrame(i, 1, matrices);
    }
    bend[i * 2] = bendAmt;
    bend[i * 2 + 1] = 0;
  }
}

function writeFrame(i: number, side: number, out: Float32Array) {
  // canonical left wing → mirror x for the right wing
  if (side === -1) {
    _p.x = -_p.x;
    _d.x = -_d.x;
    _n.x = -_n.x;
  }
  _x.copy(_d);
  _z.crossVectors(_x, _n).normalize();
  _y.crossVectors(_z, _x).normalize();
  _m.makeBasis(_x, _y, _z);
  _m.setPosition(_p);
  _m.toArray(out, i * 16);
  void _q;
}

export {NECK_PIVOT};
