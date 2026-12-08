// Dichroic crystal for the eagle, rendered as two glass layers:
//   PASS_DEPTH — depth of the nearest eagle surface,
//   PASS_BACK  — the next layer behind it (front layer discarded), shaded over the sky,
//   front      — the nearest layer, refracting the sky + back layer so far feathers show through near ones.
// Colour is art-directed per act: pigment, deep core and a three-colour thin-film palette (no muddy rainbow).
import {DoubleSide, ShaderMaterial, Vector2, Vector3, type Texture} from 'three';
import {NOISE} from './common';

export type Pass = 'depth' | 'back' | 'front';
export type GlassUniforms = ReturnType<typeof glassUniforms>;
const v3 = (x = 1, y = 1, z = 1) => ({value: new Vector3(x, y, z)});
export function glassUniforms() {
  return {
    uBg: {value: null as Texture | null},
    uBack: {value: null as Texture | null},
    uDepth: {value: null as Texture | null},
    uNear: {value: 0.01},
    uFar: {value: 400},
    uRes: {value: new Vector2(1, 1)},
    uTime: {value: 0},
    uWind: {value: 1},
    uPig: v3(0.1, 0.5, 0.7),
    uPigW: v3(0.95, 0.97, 1),
    uDeep: v3(0.02, 0.05, 0.2),
    uFilmA: v3(0.2, 0.9, 0.85),
    uFilmB: v3(1, 0.75, 0.3),
    uFilmC: v3(1, 0.35, 0.65),
    uEmis: v3(1, 0.8, 0.4),
    uEmisAmt: {value: 0},
    uSunDir: {value: new Vector3(0, 0.3, 1).normalize()},
    uSunCol: v3(1, 0.97, 0.9),
    uSkyTop: v3(0.3, 0.5, 0.8),
    uSkyHor: v3(0.9, 0.85, 0.8),
    uIrid: {value: 0.6},
    uTrans: {value: 0.3},
    uRefract: {value: 0.06},
    uDark: {value: 0},
    uFade: {value: 1},
    uGlow: {value: 0},
  };
}

const FRAG_COMMON = /* glsl */ `
#include <packing>
uniform sampler2D uBg, uBack, uDepth;
uniform vec2 uRes;
uniform float uTime, uIrid, uTrans, uRefract, uEmisAmt, uDark, uFade, uGlow, uNear, uFar;
uniform vec3 uPig, uPigW, uDeep, uFilmA, uFilmB, uFilmC, uEmis, uSunDir, uSunCol, uSkyTop, uSkyHor;
${NOISE}
vec3 dich(float x) {
  x = fract(x) * 3.0;
  return x < 1.0 ? mix(uFilmA, uFilmB, smoothstep(0.0, 1.0, x)) : x < 2.0 ? mix(uFilmB, uFilmC, smoothstep(1.0, 2.0, x)) : mix(uFilmC, uFilmA, smoothstep(2.0, 3.0, x));
}
void peel() {
#ifdef PASS_BACK
  float dF = texture2D(uDepth, gl_FragCoord.xy / uRes).r;
  float zF = perspectiveDepthToViewZ(dF, uNear, uFar);
  float zS = perspectiveDepthToViewZ(gl_FragCoord.z, uNear, uFar);
  if (zS > zF - 0.004) discard;
#endif
}
vec3 behind(vec3 N, float k) {
  vec2 suv = gl_FragCoord.xy / uRes;
  vec3 nv = normalize((viewMatrix * vec4(N, 0.0)).xyz);
  vec2 off = nv.xy * uRefract * k;
#ifdef PASS_BACK
  return vec3(texture2D(uBg, suv + off).r, texture2D(uBg, suv + off * 1.1).g, texture2D(uBg, suv + off * 1.2).b);
#else
  return vec3(texture2D(uBack, suv + off).r, texture2D(uBack, suv + off * 1.1).g, texture2D(uBack, suv + off * 1.2).b);
#endif
}
/** Shared glass shading. white: 0 body glass … 1 bald-eagle white crystal. thick: 0 thin … 1 thick core. */
vec3 crystal(vec3 N, vec3 V, float white, float thick, float var, float edge, float ridge, float sparkle, float ao) {
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float fres = pow(1.0 - ndv, 2.6);
  vec3 bg = behind(N, 0.6 + 0.8 * var);
  vec3 pig = mix(uPig, uPigW, white);
  vec3 deep = mix(uDeep, uPig * 0.35 + uDeep * 0.4, white);
  vec3 film = dich(ndv * 1.35 + var * 0.6 + uTime * 0.01);
  film = mix(film, vec3(1.0) * 0.85 + film * 0.25, white * 0.55);
  vec3 trans = bg * mix(vec3(1.0), pig * 1.5, 0.7);
  vec3 body = mix(pig, deep, clamp(thick, 0.0, 1.0) * 0.75);
  vec3 col = mix(body, trans, uTrans);
  col = mix(col, film * (0.5 + 0.65 * ndv), uIrid * (0.28 + 0.72 * fres));
  col *= ao;
  vec3 R = reflect(-V, N);
  vec3 sky = mix(uSkyHor, uSkyTop, smoothstep(-0.2, 0.7, R.y));
  col += sky * fres * 0.32;
  col += uSunCol * pow(max(dot(R, uSunDir), 0.0), 90.0) * (1.2 + 3.0 * sparkle) * (1.0 - uDark);
  col += film * (edge * 0.38 + ridge * 0.12) * (0.55 + 0.45 * uIrid);
  col += uEmis * uEmisAmt * (fres * 1.05 + edge * 0.85 + ridge * 0.45 + 0.02);
  col += uEmis * uGlow * (0.25 + fres + ridge);
  return col;
}
`;

// ───────── feathers (instanced) ─────────
const FEATHER_VERT = /* glsl */ `
attribute vec4 aShape;  // len, halfWidth, camber, asym
attribute vec4 aParams; // emarg, round, seed, cls
attribute vec4 aMisc;   // side, kind, flutter, hue
attribute vec2 aBend;   // bend, twist (dynamic)
uniform float uTime, uWind;
varying vec3 vWorld, vN, vTw;
varying vec2 vSW;
varying vec4 vInfo; // seed, cls, kind, len
varying float vHalf;

float halfW(float s, float w) {
  float W = aShape.y;
  float quill = smoothstep(0.0, 0.17, s);
  float r = aParams.y;
  float tip = pow(max(1.0 - pow(s, mix(1.7, 5.0, r)), 0.0), mix(0.8, 0.42, r));
  float hw = W * mix(0.3, 1.0, quill) * tip;
  float lead = w * aMisc.x > 0.0 ? 1.0 : 0.0;
  hw *= lead > 0.5 ? 1.0 - 0.62 * aShape.w : 1.0 + 0.1 * aShape.w;
  if (aParams.x > 0.0) hw *= 1.0 - aParams.x * smoothstep(0.42, 0.66, s) * (lead > 0.5 ? 0.45 : 1.0);
  return hw;
}
vec3 fpos(float s, float w) {
  float L = aShape.x;
  float hw = halfW(s, w);
  float z = w * hw;
  float arch = aShape.z * hw * (1.0 - w * w);
  float rachis = 0.16 * aShape.y * exp(-w * w * 40.0) * (1.0 - 0.7 * s);
  float bend = aBend.x * L * s * s;
  float fl = aMisc.z * uWind * 0.014 * L * s * s * sin(uTime * (6.5 + aMisc.w * 5.0) + aParams.z * 40.0 + s * 3.0);
  float y = arch + rachis + bend + fl;
  float tw = aBend.y * s + fl * 3.0;
  float c = cos(tw), sn = sin(tw);
  return vec3(s * L, y * c - z * sn, y * sn + z * c);
}
void main() {
  float s = position.x, w = position.y;
  vec3 p = fpos(s, w);
  float sd = min(s, 0.97);
  vec3 ps = fpos(min(sd + 0.012, 1.0), w) - fpos(max(sd - 0.012, 0.0), w);
  vec3 pw = fpos(sd, clamp(w + 0.03, -1.0, 1.0)) - fpos(sd, clamp(w - 0.03, -1.0, 1.0));
  if (dot(pw, pw) < 1e-12) pw = vec3(0.0, 0.0, 1e-4);
  vec3 n = cross(pw, ps);
  n = dot(n, n) > 1e-14 ? normalize(n) : vec3(0.0, 1.0, 0.0);
  mat4 im = modelMatrix * instanceMatrix;
  vec4 wp = im * vec4(p, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(im) * n);
  vTw = normalize(mat3(im) * pw);
  vSW = vec2(s, w);
  vInfo = vec4(aParams.z, aParams.w, aMisc.y, aShape.x);
  vHalf = halfW(s, w) / max(aShape.y, 1e-4);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FEATHER_FRAG = /* glsl */ `
${FRAG_COMMON}
varying vec3 vWorld, vN, vTw;
varying vec2 vSW;
varying vec4 vInfo;
varying float vHalf;
void main() {
#ifdef PASS_DEPTH
  gl_FragColor = vec4(1.0);
#else
  peel();
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(cameraPosition - vWorld);
  float s = vSW.x;
  float aw = abs(vSW.y);
  float L = vInfo.w;
  float seed = vInfo.x;
  float bp = (s * L - aw * vHalf * 0.05) * 260.0 + seed * 31.0;
  float nb = vnoise(vec2(bp * 0.07, aw * 5.0 + seed * 13.0));
  float barbs = 0.5 + 0.5 * sin(bp + nb * 6.0);
  float streak = vnoise(vec2(s * 7.0 + seed * 9.0, aw * 2.5 + seed * 3.0));
  float rach = exp(-aw * aw * 260.0);
  float edge = smoothstep(0.8, 1.0, aw) + smoothstep(0.9, 1.0, s) * 0.6;
  N = normalize(N + normalize(vTw) * (barbs - 0.5) * 0.32 * (1.0 - rach) * sign(vSW.y));
  float ao = mix(0.62, 1.0, smoothstep(0.0, 0.55, s)) * mix(0.86, 1.0, streak);
  float var = streak * 0.7 + seed * 0.5 + s * 0.35 + barbs * 0.1;
  float thick = 0.25 + 0.55 * (1.0 - s) * (1.0 - aw * 0.6) + 0.2 * streak;
  vec3 col = crystal(N, V, vInfo.y, thick, var, edge, rach, barbs, ao);
  gl_FragColor = vec4(col * uFade, 1.0);
#endif
}
`;

// ───────── solids: body core, head (white crystal + gold beak by aRegion), feet (gold), eyes ─────────
const SOLID_VERT = /* glsl */ `
attribute float aRegion;
varying vec3 vWorld, vN, vLocal;
varying vec2 vUv;
varying float vRegion;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  vLocal = position;
  vUv = uv;
#ifdef MODE_HEAD
  vRegion = aRegion;
#else
  vRegion = 0.0;
#endif
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
const SOLID_FRAG = /* glsl */ `
${FRAG_COMMON}
uniform float uCls;
uniform vec3 uEyeDir;
varying vec3 vWorld, vN, vLocal;
varying vec2 vUv;
varying float vRegion;
vec3 gold(vec3 N, vec3 V) {
  float ndv = clamp(dot(N, V), 0.0, 1.0);
  float fres = pow(1.0 - ndv, 3.0);
  vec3 L = normalize(uSunDir + vec3(0.0, 0.8, 0.0));
  float wrap = 0.5 + 0.5 * dot(N, L);
  float st = vnoise(vLocal.yz * 260.0) * 0.5 + vnoise(vLocal.xz * 90.0) * 0.5;
  vec3 hi = vec3(1.0, 0.74, 0.2), lo = vec3(0.36, 0.14, 0.02);
  vec3 c = mix(lo, hi, smoothstep(0.15, 0.95, wrap)) * (0.88 + 0.24 * st);
  c = mix(c, behind(N, 0.5) * hi * 1.35, 0.22);
  vec3 R = reflect(-V, N);
  c += vec3(1.0, 0.9, 0.7) * pow(max(dot(R, L), 0.0), 60.0) * 2.4;
  c += mix(vec3(1.0, 0.55, 0.2), vec3(1.0, 0.95, 0.8), ndv) * fres * 0.7;
  c += hi * (0.22 * uDark + uEmisAmt * 0.25);
  return c;
}
void main() {
#ifdef PASS_DEPTH
  gl_FragColor = vec4(1.0);
#else
  peel();
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(cameraPosition - vWorld);
#if defined(MODE_GOLD)
  vec3 col = gold(N, V);
#elif defined(MODE_EYE)
  vec3 d = normalize(vLocal);
  float c = dot(d, uEyeDir);
  float r = acos(clamp(c, -1.0, 1.0)) / 0.95;
  vec3 axisU = normalize(cross(uEyeDir, vec3(0.0, 1.0, 0.0)));
  vec3 axisV = cross(axisU, uEyeDir);
  float a = atan(dot(d, axisV), dot(d, axisU));
  float fib = vnoise(vec2(a * 6.0, r * 5.0)) * 0.55 + 0.45 * vnoise(vec2(a * 22.0, r * 11.0));
  vec3 iris = mix(vec3(0.62, 0.3, 0.03), vec3(1.15, 0.8, 0.22), fib) * 1.5;
  iris *= mix(1.0, 0.3, smoothstep(0.72, 1.0, r));
  vec3 col = mix(iris, vec3(0.002), smoothstep(0.38, 0.33, r));
  col = mix(col, vec3(0.015, 0.01, 0.006), smoothstep(1.0, 1.06, r));
  vec3 R = reflect(-V, N);
  col += vec3(1.0) * pow(max(dot(R, normalize(uSunDir + vec3(0.0, 0.5, 0.0))), 0.0), 220.0) * 6.0;
  col += vec3(1.0) * pow(max(dot(R, normalize(vec3(-0.4, 0.8, -0.3))), 0.0), 400.0) * 3.0;
  col += mix(uSkyHor, uSkyTop, 0.5) * pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0) * 0.5;
#else
  float st = vnoise(vLocal.xz * 180.0 + vLocal.y * 60.0);
  float white = uCls;
#ifdef MODE_HEAD
  white = 1.0;
#endif
  vec3 col = crystal(N, V, white, 0.75, st, 0.0, 0.0, st, 0.85);
#ifdef MODE_HEAD
  if (vRegion > 0.001) col = mix(col, gold(N, V), smoothstep(0.2, 0.8, vRegion));
#endif
#endif
  gl_FragColor = vec4(col * uFade, 1.0);
#endif
}
`;

function defs(pass: Pass, extra: Record<string, number> = {}) {
  const d: Record<string, number> = {...extra};
  if (pass === 'depth') d.PASS_DEPTH = 1;
  if (pass === 'back') d.PASS_BACK = 1;
  return d;
}
export function featherMaterial(u: GlassUniforms, pass: Pass = 'front') {
  return new ShaderMaterial({uniforms: u, vertexShader: FEATHER_VERT, fragmentShader: FEATHER_FRAG, side: DoubleSide, defines: defs(pass), colorWrite: pass !== 'depth'});
}
export function solidMaterial(u: GlassUniforms, mode: 'core' | 'head' | 'gold' | 'eye', pass: Pass = 'front', cls = 0, eyeDir = new Vector3(1, 0, 0)) {
  const extra: Record<string, number> = mode === 'gold' ? {MODE_GOLD: 1} : mode === 'eye' ? {MODE_EYE: 1} : mode === 'head' ? {MODE_HEAD: 1} : {};
  return new ShaderMaterial({
    uniforms: {...u, uCls: {value: cls}, uEyeDir: {value: eyeDir}},
    vertexShader: SOLID_VERT,
    fragmentShader: SOLID_FRAG,
    defines: defs(pass, extra),
    side: DoubleSide,
    colorWrite: pass !== 'depth',
  });
}
