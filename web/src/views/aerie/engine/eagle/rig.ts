// Procedural flight rig. Canonical LEFT wing in body space: +X out (span), +Y up, +Z forward (head).
// The right wing is the mirror. Bones: humerus (shoulder→elbow), forearm (elbow→wrist), hand (wrist→tip).
import {Vector3} from 'three';
import {clamp, lerp} from '../math';

export const L_HUM = 0.22;
export const L_FORE = 0.31;
export const L_HAND = 0.16;
export const SHOULDER = new Vector3(0.085, 0.072, 0.085);
export const NECK_PIVOT = new Vector3(0, 0.08, 0.235);
export const TAIL_BASE = new Vector3(0, 0.035, -0.275);

export type Frame = {o: Vector3; s: Vector3; n: Vector3; f: Vector3};
export type PoseIn = {
  phase: number; // flap phase (rad)
  flap: number; // amplitude (rad)
  glide: number; // 0..1 steady extended wing
  disp: number; // 0..1 heraldic raised wings
  tuck: number; // 0..1 stoop / folded
  tail: number; // 0..1 fan spread
  hy: number;
  hp: number;
  time: number;
  burst: number; // 0..1 "call" flourish envelope
};
export type WingState = {hum: Frame; fore: Frame; hand: Frame; elbow: Vector3; wrist: Vector3; tip: Vector3; spread: number; bendPrim: number; bendSec: number; twist: number};
export type RigOut = {wing: WingState; bob: number; tailSpread: number; tailPitch: number; hy: number; hp: number; bodyPitch: number};

const rotY = (v: Vector3, a: number) => {
  const c = Math.cos(a), s = Math.sin(a);
  const x = v.x * c + v.z * s;
  const z = -v.x * s + v.z * c;
  v.x = x;
  v.z = z;
  return v;
};
const rotAxis = (v: Vector3, axis: Vector3, a: number) => v.applyAxisAngle(axis, a);

function frameFrom(o: Vector3, parent: {s: Vector3; n: Vector3; f: Vector3}, sweepBack: number, elev: number, twist: number): Frame {
  // Rotate parent frame: sweep about parent n (back = toward -f), elevate about parent f (up = toward n), twist about new s.
  const s = parent.s.clone();
  const n = parent.n.clone();
  const f = parent.f.clone();
  // sweep (yaw in the wing plane): s rotates toward -f by sweepBack
  rotAxis(s, parent.n, sweepBack);
  rotAxis(f, parent.n, sweepBack);
  // elevation (dihedral): s rotates toward n about f
  rotAxis(s, f, elev);
  rotAxis(n, f, elev);
  // twist about the span (leading edge down = +)
  rotAxis(n, s, -twist);
  rotAxis(f, s, -twist);
  return {o: o.clone(), s: s.normalize(), n: n.normalize(), f: f.normalize()};
}

const BASE = {s: new Vector3(1, 0, 0), n: new Vector3(0, 1, 0), f: new Vector3(0, 0, 1)};

/** Shaped flap wave: quicker downstroke, softer top. */
const wave = (p: number) => Math.sin(p + 0.32 * Math.sin(p));

export function solveRig(p: PoseIn): RigOut {
  const A = p.flap * (1 + 0.45 * p.burst);
  const ph = p.phase;
  const cosP = Math.cos(ph);
  const up = Math.max(0, cosP); // upstroke portion (elev increasing)
  const down = Math.max(0, -cosP);

  // ── base pose blend ── glide/extended (default), displayed (raised), tuck (folded)
  const disp = clamp(p.disp);
  const tuck = clamp(p.tuck);
  let humElev = lerp(0.1, 0.62, disp);
  let humSweep = lerp(0.34, 0.12, disp);
  let foreRel = lerp(-0.56, -0.5, disp); // forearm swings forward relative to humerus
  let foreElev = lerp(0.03, 0.12, disp);
  let handRel = lerp(0.46, 0.36, disp);
  let handElev = lerp(0.05, 0.42, disp);
  let twist = lerp(0.02, -0.05, disp);
  let spread = lerp(1.0, 1.08, disp);
  // stoop fold
  humElev = lerp(humElev, 0.35, tuck);
  humSweep = lerp(humSweep, 1.05, tuck);
  foreRel = lerp(foreRel, -1.6, tuck);
  handRel = lerp(handRel, 2.05, tuck);
  spread = lerp(spread, 0.25, tuck);

  // ── flap overlay ── amplitude falls off in glide
  const fa = A * (1 - 0.85 * p.glide);
  humElev += fa * wave(ph);
  foreElev += fa * 0.42 * wave(ph - 0.55);
  handElev += fa * 0.75 * wave(ph - 1.05);
  humSweep += fa * 0.22 * cosP; // forward on the downstroke
  foreRel -= fa * 0.55 * up; // wing flexes on the upstroke
  handRel += fa * 0.8 * up;
  twist += fa * 0.22 * -cosP;
  spread *= 1 - 0.22 * fa * up;

  // glide breathing: tiny pitch/dihedral drift so it never freezes
  const breathe = Math.sin(p.time * 0.9) * 0.025 * p.glide;
  humElev += breathe;
  handElev += breathe * 1.6;

  // ── chain ──
  const hum = frameFrom(SHOULDER, BASE, humSweep, humElev, twist * 0.5);
  const elbow = SHOULDER.clone().addScaledVector(hum.s, L_HUM);
  const fore = frameFrom(elbow, hum, foreRel, foreElev, twist * 0.3);
  const wrist = elbow.clone().addScaledVector(fore.s, L_FORE);
  const hand = frameFrom(wrist, fore, handRel, handElev, twist);
  const tip = wrist.clone().addScaledVector(hand.s, L_HAND);

  // aerodynamic load bends flight feathers up on the downstroke; glide keeps tips gently lifted
  const bendPrim = 0.06 + 0.1 * p.glide + 0.34 * fa * down - 0.12 * fa * up + 0.06 * disp;
  const bendSec = 0.03 + 0.04 * p.glide + 0.16 * fa * down - 0.06 * fa * up;

  return {
    wing: {hum, fore, hand, elbow, wrist, tip, spread, bendPrim, bendSec, twist},
    bob: -0.045 * fa * Math.sin(ph - 0.7),
    tailSpread: clamp(lerp(0.35, 1, p.tail) * (1 - 0.6 * tuck) + 0.1 * fa * down),
    tailPitch: 0.06 * fa * Math.sin(ph + 0.9) + lerp(0.04, 0.16, disp) - 0.1 * tuck,
    hy: p.hy,
    hp: p.hp,
    bodyPitch: 0.03 * fa * Math.sin(ph - 0.2),
  };
}

/** Blend two bone frames (for coverts spanning the arm). */
export function blendFrame(a: Frame, b: Frame, t: number): Frame {
  const s = a.s.clone().lerp(b.s, t).normalize();
  const n0 = a.n.clone().lerp(b.n, t);
  const f = new Vector3().crossVectors(s, n0).normalize(); // right-handed (s, n, f): f = s × n
  const n = new Vector3().crossVectors(f, s).normalize();
  return {o: a.o.clone().lerp(b.o, t), s, n, f};
}

export {rotY};
