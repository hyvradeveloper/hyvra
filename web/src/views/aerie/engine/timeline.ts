// The whole film is authored here, like a Blender timeline: t runs 0 → 20, one unit per section.
// Section lengths (vh of scroll) set the pacing; every track is sampled at the same t.
import {clamp} from './math';

/** Scroll length of each section in vh (4380vh in all). */
export const SECTIONS = [120, 160, 300, 300, 200, 300, 500, 200, 90, 90, 170, 190, 320, 60, 60, 110, 150, 520, 200, 340];
export const T_END = SECTIONS.length;
const TOTAL = SECTIONS.reduce((a, b) => a + b, 0);
const CUM = SECTIONS.reduce<number[]>((acc, v) => (acc.push((acc[acc.length - 1] ?? 0) + v), acc), []);
export const SCROLL_VH = TOTAL;

/** 0..1 page progress → timeline t (0..20). */
export function progressToT(p: number) {
  const vh = clamp(p) * TOTAL;
  for (let i = 0; i < SECTIONS.length; i++) {
    const start = i === 0 ? 0 : CUM[i - 1];
    if (vh <= CUM[i]) return i + (vh - start) / SECTIONS[i];
  }
  return T_END;
}
/** timeline t → 0..1 page progress (for "jump to" links). */
export function tToProgress(t: number) {
  const i = Math.min(SECTIONS.length - 1, Math.floor(clamp(t, 0, T_END - 1e-6)));
  const start = i === 0 ? 0 : CUM[i - 1];
  return (start + (t - i) * SECTIONS[i]) / TOTAL;
}

// ───────────────────────────── track primitives ─────────────────────────────
type K = [number, number];
const sm = (x: number) => x * x * (3 - 2 * x);

/** Eased scalar: smoothstep between neighbouring keys (natural holds). */
export function scalar(keys: K[]) {
  return (t: number) => {
    if (t <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < keys.length; i++) {
      if (t <= keys[i][0]) {
        const [t0, v0] = keys[i - 1];
        const [t1, v1] = keys[i];
        return v0 + (v1 - v0) * sm((t - t0) / (t1 - t0 || 1));
      }
    }
    return keys[keys.length - 1][1];
  };
}

/** C1 Catmull–Rom over non-uniform keys, for flight paths. */
export function spline(keys: K[]) {
  const n = keys.length;
  const m = keys.map((_, i) => {
    if (i === 0 || i === n - 1) return 0;
    const [ta, va] = keys[i - 1];
    const [tb, vb] = keys[i + 1];
    return (vb - va) / (tb - ta);
  });
  return (t: number) => {
    if (t <= keys[0][0]) return keys[0][1];
    for (let i = 1; i < n; i++) {
      if (t <= keys[i][0]) {
        const [t0, p0] = keys[i - 1];
        const [t1, p1] = keys[i];
        const h = t1 - t0 || 1;
        const s = (t - t0) / h;
        const s2 = s * s;
        const s3 = s2 * s;
        return (2 * s3 - 3 * s2 + 1) * p0 + (s3 - 2 * s2 + s) * h * m[i - 1] + (-2 * s3 + 3 * s2) * p1 + (s3 - s2) * h * m[i];
      }
    }
    return keys[n - 1][1];
  };
}

export type RGB = [number, number, number];
const srgbToLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
export const hex = (h: string): RGB => {
  const v = parseInt(h.replace('#', ''), 16);
  return [srgbToLin(((v >> 16) & 255) / 255), srgbToLin(((v >> 8) & 255) / 255), srgbToLin((v & 255) / 255)];
};
export function color(keys: [number, string][]) {
  const lin = keys.map(([t, h]) => [t, hex(h)] as [number, RGB]);
  const ch = [0, 1, 2].map((c) => scalar(lin.map(([t, v]) => [t, v[c]] as K)));
  return (t: number): RGB => [ch[0](t), ch[1](t), ch[2](t)];
}

/** Builds one track per field from sparse keyframe objects (a key only sets the fields it names). */
function fields<T extends {t: number}>(keys: T[], make: (k: K[]) => (t: number) => number) {
  const names = new Set<string>();
  keys.forEach((k) => Object.keys(k).forEach((n) => n !== 't' && names.add(n)));
  const out: Record<string, (t: number) => number> = {};
  names.forEach((name) => {
    const ks = keys.filter((k) => (k as Record<string, unknown>)[name] !== undefined).map((k) => [k.t, (k as unknown as Record<string, number>)[name]] as K);
    out[name] = make(ks);
  });
  return out;
}

// ───────────────────────────── camera ─────────────────────────────
// The camera dollies forward (+Z) through the sky chasing the eagle on a 34-unit run,
// then parks over the aerie, circles the summits (director.ts), lands by the egg and looks up for the finale.
const cam = fields(
  [
    {t: 0, z: 0, y: 0, pitch: 0.13, yaw: 0, roll: 0, fov: 40},
    {t: 1, z: 6, roll: -0.05},
    {t: 2, z: 12.5, pitch: 0.1, roll: 0.04},
    {t: 3, z: 19.5, pitch: 0.12, roll: -0.03},
    {t: 3.6, pitch: 0.2},
    {t: 4, z: 26, pitch: 0.05, roll: 0},
    {t: 4.6, pitch: 0.02},
    {t: 5, z: 31.5, pitch: 0.06},
    {t: 6, z: 37.5, pitch: 0.08, roll: 0.03, fov: 42},
    {t: 7, z: 44, roll: -0.04},
    {t: 8, z: 50.5, pitch: 0.12, roll: 0},
    {t: 9, z: 55.5, pitch: 0.05},
    {t: 10, z: 59.5, pitch: 0.0, fov: 40},
    {t: 10.7, pitch: -0.12},
    {t: 11, z: 62.5},
    {t: 12, z: 63.6},
    // 13.35 → 18.35 is overridden by the orbit in director.ts; these keys meet it at both ends
    {t: 13.3, z: 63.6, y: 0, pitch: -0.12},
    {t: 18.35, z: 64.2, y: 0.2, pitch: -0.2526},
    {t: 18.62, pitch: 0.52},
    {t: 18.95, pitch: 0.3},
    {t: 19.35, pitch: 0.1},
    {t: 19.95, z: 64.2, y: 0.2, pitch: 0.08, fov: 40},
  ],
  scalar,
);

// ───────────────────────────── eagle ─────────────────────────────
// p = [right, up, ahead] relative to the camera. yaw: + turns toward screen right; pitch: + nose up;
// bank: + right wing down. Pose: flap amplitude (rad) / hz, glide 0..1, disp = heraldic raised wings,
// tuck = stoop, tail = fan spread, hy/hp = head yaw/pitch, vis = visible.
type BirdKey = {t: number; p?: [number, number, number]; yaw?: number; pitch?: number; bank?: number; flap?: number; hz?: number; glide?: number; disp?: number; tuck?: number; tail?: number; hy?: number; hp?: number; vis?: number};
const BIRD: BirdKey[] = [
  {t: 0.0, p: [0.0, -0.42, 2.3], yaw: 0, pitch: 0.32, bank: 0, flap: 0.78, hz: 0.95, glide: 0, disp: 0.3, tuck: 0, tail: 0.65, hy: 0, hp: 0.15, vis: 1},
  {t: 0.45, p: [0.5, -0.25, 2.8], disp: 0, yaw: 0.32, pitch: 0.18, bank: 0.42, flap: 0.55, hz: 0.9},
  {t: 1.0, p: [1.25, 0.0, 3.5], yaw: 0.52, pitch: 0.06, bank: 0.55, flap: 0.18, glide: 0.85},
  {t: 1.5, p: [0.35, 0.42, 3.1], yaw: -0.42, pitch: 0.0, bank: -0.55, flap: 0.1, glide: 1, hy: -0.2},
  {t: 2.0, p: [-1.2, 0.52, 2.15], yaw: -0.55, bank: -0.32, glide: 1, hy: 0},
  {t: 2.6, p: [-1.3, 0.22, 2.55], yaw: -0.18, bank: -0.12, flap: 0.38, hz: 0.85, glide: 0.35},
  {t: 3.05, p: [-0.75, 0.78, 4.2], yaw: 0.22, pitch: 0.34, bank: 0.18, flap: 0.7, hz: 1.05, glide: 0},
  {t: 3.35, p: [0.0, 1.95, 5.8], yaw: 0.12, pitch: 0.46, bank: 0.05, flap: 0.8},
  {t: 3.65, p: [0.85, 3.3, 7.4], yaw: 0.3, pitch: 0.62, flap: 0.72},
  {t: 3.8, p: [1.4, 5.6, 9.0], vis: 1},
  {t: 3.82, vis: 0},
  {t: 4.22, p: [0.2, -4.3, 2.6], yaw: 0, pitch: 0.92, bank: 0, flap: 0.28, hz: 0.68, disp: 1, tail: 0.9},
  {t: 4.24, vis: 1},
  {t: 4.55, p: [0.2, -2.2, 2.8], pitch: 0.74, flap: 0.34, hz: 0.7, disp: 1},
  {t: 4.95, p: [0.0, -0.8, 3.0], pitch: 0.46, flap: 0.46, hz: 0.75, disp: 0.8},
  {t: 5.45, p: [0.0, -0.41, 3.1], pitch: 0.3, flap: 0.55, hz: 0.8, disp: 0.6, tail: 0.75},
  {t: 6.0, p: [0.0, -0.45, 2.0], yaw: 0, pitch: 0.2, bank: 0, flap: 0.6, hz: 0.85, disp: 0.25, glide: 0},
  {t: 6.3, p: [0.9, -0.35, 2.1], yaw: 0.6, bank: 0.5, flap: 0.32, glide: 0.5, disp: 0},
  {t: 6.6, p: [1.6, -0.1, 1.25], yaw: 0.9, pitch: 0.05, bank: 0.7, flap: 0.05, glide: 1},
  {t: 6.85, p: [0.6, 0.2, 2.6], yaw: -0.7, bank: -0.6, glide: 1},
  {t: 7.1, p: [-1.4, 0.0, 1.6], yaw: -0.9, bank: -0.7, glide: 1},
  {t: 7.35, p: [-0.3, -0.5, 2.8], yaw: 0.4, pitch: 0.12, bank: 0.5, flap: 0.5, hz: 0.9, glide: 0.2},
  {t: 7.65, p: [1.5, 0.2, 1.6], yaw: 0.8, bank: 0.6, flap: 0.1, glide: 1},
  {t: 8.0, p: [1.6, 1.6, 4.5], yaw: 0.4, pitch: 0.4, bank: 0.2, flap: 0.7, hz: 1.0, glide: 0},
  {t: 8.25, p: [0.0, -0.15, 4.2], yaw: 0, pitch: 0.25, bank: 0, flap: 0.5, hz: 0.7, disp: 0.7},
  {t: 9.0, p: [0.0, 0.1, 4.4], pitch: 0.22, flap: 0.45, hz: 0.62, disp: 0.9},
  {t: 9.6, p: [0.0, 1.25, 4.8], pitch: 0.5, flap: 0.7, hz: 0.8, disp: 0.4},
  {t: 10.0, p: [0.0, 3.6, 5.5], pitch: 0.7, flap: 0.8, disp: 0},
  {t: 10.15, p: [0.0, 5.2, 6.0], vis: 1},
  {t: 10.17, vis: 0, yaw: 0, bank: 0, hy: 0, hp: 0.15, tail: 0.75, tuck: 0, glide: 0},
  // finale: it swoops up out of the light toward us and soars, wings wide, head-on
  {t: 18.52, p: [0.0, -2.4, 2.4], yaw: Math.PI, pitch: -0.25, bank: 0, flap: 0.55, hz: 0.75, glide: 0.2, disp: 0.15, tuck: 0, tail: 1, hy: 0, hp: 0.05},
  {t: 18.54, vis: 1},
  {t: 18.85, p: [0.0, 0.35, 2.9], pitch: 0.2, flap: 0.45},
  {t: 19.2, p: [0.0, 0.62, 3.2], pitch: 0.12, flap: 0.3, hz: 0.6, glide: 0.8, disp: 0.1},
  {t: 19.62, p: [0.0, 0.5, 3.05], pitch: 0.08, hy: 0, hp: 0.05},
  {t: 19.82, hy: 0.42, hp: 0.02},
  {t: 20.0, p: [0.0, 0.5, 3.0]},
];
const birdKeys = BIRD.map((k) => {
  const {p, ...rest} = k;
  return p ? {...rest, px: p[0], py: p[1], pz: p[2]} : rest;
});
const birdPath = fields(
  birdKeys.map((k) => ({t: k.t, px: (k as {px?: number}).px, py: (k as {py?: number}).py, pz: (k as {pz?: number}).pz})).filter((k) => k.px !== undefined) as {t: number}[],
  spline,
);
const birdPose = fields(
  birdKeys.map(({t, yaw, pitch, bank, flap, hz, glide, disp, tuck, tail, hy, hp}) => ({t, yaw, pitch, bank, flap, hz, glide, disp, tuck, tail, hy, hp})),
  scalar,
);
const visKeys = BIRD.filter((k) => k.vis !== undefined).map((k) => [k.t, k.vis!] as K);
const birdVis = (t: number) => {
  let v = visKeys[0][1];
  for (const [kt, kv] of visKeys) if (t >= kt) v = kv;
  return v;
};

// ───────────────────────────── environment ─────────────────────────────
// Acts: DAY (cerulean + champagne) → GOLD (honey hour) → NIGHT (petrol + gold beam) → AURORA → the eye.
const env = fields(
  [
    {t: 0, sunEl: 0.32, sunAz: 0.0, sunSize: 1, sunI: 1, halo: 1, clouds: 1, stars: 0, aurora: 0, mountains: 0, beam: 0, dark: 0, emblem: 0, irid: 0.62, trans: 0.28, refract: 0.06, emis: 0, text: 0, bloom: 0.55, exposure: 1.0, iris: 0, grain: 0.03, nest: 0, build: 0, egg: 0, crack: 0, burst: 0, terrain: 0},
    {t: 3.45, halo: 1, emblem: 0},
    {t: 3.8, halo: 0.15, emblem: 1, sunSize: 0.8},
    {t: 4.6, halo: 0.15, emblem: 1},
    {t: 4.95, halo: 0.85, emblem: 0, sunSize: 1.15, bloom: 0.6, trans: 0.3},
    {t: 7.6, dark: 0, clouds: 1, stars: 0, sunI: 1, text: 0, bloom: 0.6},
    {t: 8.35, dark: 1, clouds: 0.35, stars: 1, sunI: 0, halo: 0, text: 1, emis: 0.35, bloom: 0.85, irid: 0.55, trans: 0.62, refract: 0.075},
    {t: 9.9, beam: 0, nest: 0, build: 0},
    {t: 10.25, nest: 1},
    {t: 10.6, beam: 0.85, clouds: 0.0},
    {t: 10.9, egg: 0},
    {t: 11.55, build: 1, egg: 1},
    {t: 13.35, beam: 0.85, terrain: 0},
    {t: 13.75, beam: 0},
    {t: 13.95, terrain: 1},
    {t: 17.85, terrain: 1, crack: 0},
    {t: 18.05, beam: 0},
    {t: 18.36, crack: 1, burst: 0, terrain: 0.4, beam: 0.35},
    {t: 18.42, egg: 1},
    {t: 18.44, burst: 1, beam: 1.4},
    {t: 18.47, egg: 0},
    {t: 18.62, nest: 1},
    {t: 18.75, burst: 0, nest: 0, terrain: 0, beam: 0.2, aurora: 0, mountains: 0, clouds: 0},
    {t: 19.05, beam: 0, aurora: 1, mountains: 1, clouds: 0.75, emis: 0.45, irid: 0.5, trans: 0.5, bloom: 0.95},
    {t: 19.75, iris: 0, exposure: 1},
    {t: 19.93, iris: 1},
    {t: 20, iris: 1},
  ],
  scalar,
);
const palette = {
  skyTop: color([[0, '#5b93d1'], [3.9, '#6a9bd3'], [4.6, '#c77d84'], [7.6, '#b9727e'], [8.0, '#3f3350'], [8.4, '#02070b'], [18.6, '#02070b'], [19.0, '#01040a']]),
  skyMid: color([[0, '#b4d1ea'], [3.9, '#c2d6ea'], [4.6, '#efae8c'], [7.6, '#eba68b'], [8.0, '#6b4a5c'], [8.4, '#04121a'], [18.6, '#04121a'], [19.0, '#031019']]),
  skyHor: color([[0, '#f0e0cc'], [3.9, '#f3e5d6'], [4.6, '#ffdcab'], [7.6, '#ffd3a8'], [8.0, '#9a6a66'], [8.4, '#0a2230'], [18.6, '#0a2230'], [19.0, '#082429']]),
  sun: color([[0, '#fff7ea'], [4.0, '#fff7ea'], [4.6, '#ffdca0'], [8, '#ffc58a']]),
  cloudLit: color([[0, '#ffffff'], [4, '#fffaf2'], [4.6, '#ffe2c2'], [7.8, '#ffd4b2'], [8.4, '#1a2c38'], [18.7, '#1a2c38'], [19.05, '#2f7d6b']]),
  cloudShade: color([[0, '#8ea9cb'], [4, '#9fb3d0'], [4.6, '#c98a86'], [7.8, '#b97a80'], [8.4, '#06121a'], [18.7, '#06121a'], [19.05, '#04141a']]),
  beam: color([[0, '#ffd58a'], [20, '#ffd58a']]),
  // dichroic crystal per act: pigment, bald-eagle white, deep core, three-colour thin film, edge emission
  pig: color([[0, '#1d86ad'], [3.9, '#1f88b0'], [4.6, '#c23b5e'], [7.7, '#b83a62'], [8.35, '#21566c'], [18.6, '#21566c'], [19.0, '#123f45']]),
  pigW: color([[0, '#f2f6ff'], [3.9, '#f2f6ff'], [4.6, '#fff0de'], [8.35, '#d9eef5'], [19.0, '#bfe6e0']]),
  deep: color([[0, '#0d2459'], [3.9, '#0e255c'], [4.6, '#3a0d2c'], [7.7, '#3a0d2c'], [8.35, '#020a10'], [19.0, '#01060a']]),
  filmA: color([[0, '#33e0d0'], [3.9, '#33e0d0'], [4.6, '#ffb347'], [7.7, '#ffb347'], [8.35, '#8fe9ff'], [18.6, '#8fe9ff'], [19.0, '#46ffb4']]),
  filmB: color([[0, '#ffc857'], [3.9, '#ffc857'], [4.6, '#ff4f8b'], [7.7, '#ff4f8b'], [8.35, '#ffd27a'], [18.6, '#ffd27a'], [19.0, '#8a5cff']]),
  filmC: color([[0, '#ff5fa2'], [3.9, '#ff5fa2'], [4.6, '#8a5cff'], [7.7, '#8a5cff'], [8.35, '#8fa2ff'], [18.6, '#8fa2ff'], [19.0, '#3ad7ff']]),
  emis: color([[0, '#ffffff'], [8.0, '#ffd27a'], [18.6, '#ffd27a'], [19.0, '#5dffc0']]),
};

export type Shot = ReturnType<typeof sample>;
export function sample(t: number) {
  const e: Record<string, number> = {};
  for (const k in env) e[k] = env[k](t);
  return {
    t,
    cam: {z: cam.z(t), y: cam.y(t), pitch: cam.pitch(t), yaw: cam.yaw(t), roll: cam.roll(t), fov: cam.fov(t)},
    bird: {
      rel: [birdPath.px(t), birdPath.py(t), birdPath.pz(t)] as [number, number, number],
      yaw: birdPose.yaw(t),
      pitch: birdPose.pitch(t),
      bank: birdPose.bank(t),
      flap: birdPose.flap(t),
      hz: birdPose.hz(t),
      glide: birdPose.glide(t),
      disp: birdPose.disp(t),
      tuck: birdPose.tuck(t),
      tail: birdPose.tail(t),
      hy: birdPose.hy(t),
      hp: birdPose.hp(t),
      vis: birdVis(t),
    },
    env: e,
    col: {
      skyTop: palette.skyTop(t),
      skyMid: palette.skyMid(t),
      skyHor: palette.skyHor(t),
      sun: palette.sun(t),
      cloudLit: palette.cloudLit(t),
      cloudShade: palette.cloudShade(t),
      beam: palette.beam(t),
      pig: palette.pig(t),
      pigW: palette.pigW(t),
      deep: palette.deep(t),
      filmA: palette.filmA(t),
      filmB: palette.filmB(t),
      filmC: palette.filmC(t),
      emis: palette.emis(t),
    },
  };
}

/** The summits (case study) chapter runs over this t range. */
export const SUMMIT_T: [number, number] = [14.05, 17.85];
