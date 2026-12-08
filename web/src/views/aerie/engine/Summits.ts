// Case studies as an eagle's-eye survey: a night terrain drawn only with gold contour lines, the aerie on the
// central summit and six project summits around it, each crowned by a slender glass beacon. The camera circles
// the aerie like a soaring eagle; the nearest summit's label (DOM) rises into view.
import {BufferAttribute, BufferGeometry, DoubleSide, Group, Mesh, PerspectiveCamera, PlaneGeometry, ShaderMaterial, Vector2, Vector3} from 'three';
import {NOISE} from './shaders/common';
import {damp} from './math';

export const RING_R = 3.3;
export const SUMMIT_COUNT = 6;
/** Angle of summit k on the ring (camera passes them in order). */
export const summitAngle = (k: number) => -Math.PI / 2 + ((k + 0.5) / SUMMIT_COUNT) * Math.PI * 2;

const hash = (x: number, y: number) => {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
};
const vnoise = (x: number, y: number) => {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy), b = hash(ix + 1, iy), c = hash(ix, iy + 1), d = hash(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
};
const ridged = (x: number, y: number) => {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < 5; i++) {
    const n = 1 - Math.abs(vnoise(x * f, y * f) * 2 - 1);
    s += n * n * a;
    f *= 2.07;
    a *= 0.5;
  }
  return s;
};
const smax = (a: number, b: number, k: number) => {
  const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (a - b)) / k));
  return b + (a - b) * h + k * h * (1 - h);
};

/** Height relative to the aerie (nest base ≈ −0.17). */
export function terrainHeight(x: number, z: number) {
  const d2 = x * x + z * z;
  let h = -0.17 - 2.1 * (1 - Math.exp(-d2 / 1.6));
  for (let k = 0; k < SUMMIT_COUNT; k++) {
    const a = summitAngle(k);
    const px = Math.cos(a) * RING_R, pz = Math.sin(a) * RING_R;
    const dk = (x - px) ** 2 + (z - pz) ** 2;
    const top = -0.78 - 0.18 * ((k * 37) % 5) / 4;
    h = smax(h, top - 1.4 * (1 - Math.exp(-dk / 0.42)), 0.35);
  }
  const base = -2.5 + 0.55 * ridged(x * 0.22 + 3.1, z * 0.22 + 7.7);
  h = smax(h, base, 0.6);
  h += 0.16 * (ridged(x * 0.9, z * 0.9) - 0.35) * Math.min(1, d2 / 0.6);
  return h;
}
export function summitTop(k: number) {
  const a = summitAngle(k);
  const x = Math.cos(a) * RING_R, z = Math.sin(a) * RING_R;
  let best = -9;
  let bx = x, bz = z;
  for (let i = -3; i <= 3; i++)
    for (let j = -3; j <= 3; j++) {
      const h = terrainHeight(x + i * 0.08, z + j * 0.08);
      if (h > best) [best, bx, bz] = [h, x + i * 0.08, z + j * 0.08];
    }
  return new Vector3(bx, best, bz);
}

function spireGeometry() {
  // slender hexagonal bipyramid (a crystal), 6 sides
  const pos: number[] = [];
  const top = [0, 0.42, 0], bot = [0, -0.1, 0];
  const ring: number[][] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    ring.push([Math.cos(a) * 0.045, 0.04, Math.sin(a) * 0.045]);
  }
  for (let i = 0; i < 6; i++) {
    const a = ring[i], b = ring[(i + 1) % 6];
    pos.push(...top, ...b, ...a, ...bot, ...a, ...b);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.computeVertexNormals();
  return g;
}

export class Summits {
  group = new Group();
  tops: Vector3[] = [];
  hovered = -1;
  hover: number[] = new Array(SUMMIT_COUNT).fill(0);
  /** screen positions of each beacon tip (0..1, y down) + visibility, for the DOM labels */
  screen = Array.from({length: SUMMIT_COUNT}, () => ({x: 0, y: 0, v: 0, front: 0}));
  terrainU = {
    uFade: {value: 0},
    uTime: {value: 0},
    uLine: {value: new Vector3(0.95, 0.72, 0.4)},
    uFill: {value: new Vector3(0.006, 0.02, 0.026)},
    uFog: {value: new Vector3(0.02, 0.06, 0.08)},
    uBeacons: {value: Array.from({length: SUMMIT_COUNT}, () => new Vector3())},
    uHover: {value: new Array(SUMMIT_COUNT).fill(0)},
    uCam: {value: new Vector3()},
  };
  private spires: Mesh[] = [];
  private spireU = {uTime: {value: 0}, uFade: {value: 0}};

  constructor() {
    const size = 26, seg = 260;
    const g = new PlaneGeometry(size, size, seg, seg);
    g.rotateX(-Math.PI / 2);
    const p = g.attributes.position as BufferAttribute;
    for (let i = 0; i < p.count; i++) p.setY(i, terrainHeight(p.getX(i), p.getZ(i)));
    g.computeVertexNormals();
    const terrain = new Mesh(
      g,
      new ShaderMaterial({
        uniforms: this.terrainU,
        side: DoubleSide,
        vertexShader: /* glsl */ `
          varying vec3 vWorld, vN; varying float vH; varying vec2 vXZ;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vWorld = wp.xyz; vH = position.y; vXZ = position.xz;
            vN = normalize(mat3(modelMatrix) * normal);
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uLine, uFill, uFog, uCam;
          uniform vec3 uBeacons[${SUMMIT_COUNT}];
          uniform float uHover[${SUMMIT_COUNT}];
          uniform float uFade, uTime;
          varying vec3 vWorld, vN; varying float vH; varying vec2 vXZ;
          ${NOISE}
          float contour(float h, float spacing, float width) {
            float f = h / spacing;
            float w = fwidth(f);
            float l = abs(fract(f - 0.5) - 0.5) / max(w, 1e-4);
            return (1.0 - smoothstep(width - 0.5, width + 0.5, l)) * (1.0 - smoothstep(0.35, 0.8, w));
          }
          void main() {
            float minor = contour(vH, 0.055, 0.7);
            float major = contour(vH, 0.275, 1.1);
            float slope = 1.0 - clamp(vN.y, 0.0, 1.0);
            vec3 col = uFill * (0.6 + 0.8 * slope);
            float glow = 0.0;
            for (int k = 0; k < ${SUMMIT_COUNT}; k++) {
              float d = distance(vWorld, uBeacons[k]);
              glow += exp(-d * d * 3.0) * (0.25 + 0.75 * uHover[k]);
            }
            float aerie = exp(-dot(vXZ, vXZ) * 2.2);
            float lines = minor * 0.28 + major * 0.62;
            col += uLine * lines * (0.55 + 0.5 * glow + 0.6 * aerie);
            col += uLine * glow * 0.05;
            float dist = distance(vWorld, uCam);
            float fog = smoothstep(4.0, 15.0, dist);
            col = mix(col, uFog, fog);
            float edge = smoothstep(12.5, 9.5, length(vXZ));
            gl_FragColor = vec4(col * uFade * edge + uFog * (1.0 - edge) * uFade, 1.0);
          }
        `,
      }),
    );
    terrain.frustumCulled = false;
    this.group.add(terrain);

    const sg = spireGeometry();
    const spireMat = new ShaderMaterial({
      uniforms: {...this.spireU, uHover: {value: 0}},
      side: DoubleSide,
      vertexShader: `varying vec3 vN, vW, vL; void main() { vL = position; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: /* glsl */ `
        uniform float uTime, uFade, uHover;
        varying vec3 vN, vW, vL;
        vec3 film(float x) { return 0.55 + 0.45 * cos(6.28318 * (x + vec3(0.0, 0.31, 0.63))); }
        void main() {
          vec3 N = normalize(vN); if (!gl_FrontFacing) N = -N;
          vec3 V = normalize(cameraPosition - vW);
          float ndv = clamp(dot(N, V), 0.0, 1.0);
          float fres = pow(1.0 - ndv, 3.0);
          float core = smoothstep(0.42, -0.05, vL.y);
          vec3 col = vec3(0.03, 0.06, 0.07) + vec3(1.0, 0.76, 0.4) * (0.08 + 0.28 * uHover) * core;
          col += mix(vec3(1.0, 0.85, 0.6), film(ndv * 1.6 + vL.y * 2.0), 0.5) * fres * (0.55 + 0.6 * uHover);
          col += vec3(1.0, 0.9, 0.7) * pow(max(dot(reflect(-V, N), normalize(vec3(0.2, 1.0, 0.1))), 0.0), 50.0) * 0.9;
          col += vec3(1.0, 0.85, 0.55) * smoothstep(0.36, 0.42, vL.y) * (0.6 + 1.2 * uHover);
          gl_FragColor = vec4(col * uFade, 1.0);
        }
      `,
    });
    for (let k = 0; k < SUMMIT_COUNT; k++) {
      const top = summitTop(k);
      this.tops.push(top);
      const m = new Mesh(sg, spireMat.clone());
      (m.material as ShaderMaterial).uniforms.uTime = this.spireU.uTime;
      (m.material as ShaderMaterial).uniforms.uFade = this.spireU.uFade;
      m.position.copy(top).add(new Vector3(0, 0.16, 0));
      m.frustumCulled = false;
      this.spires.push(m);
      this.group.add(m);
    }
    this.group.visible = false;
  }

  update(o: {origin: Vector3; fade: number; time: number; dt: number; cam: PerspectiveCamera; pointer: Vector2; res: Vector2; interactive: boolean}) {
    this.group.visible = o.fade > 0.002;
    this.group.position.copy(o.origin);
    this.group.updateMatrixWorld(true);
    const U = this.terrainU;
    U.uFade.value = o.fade;
    U.uTime.value = o.time;
    U.uCam.value.copy(o.cam.position);
    this.spireU.uFade.value = o.fade;
    this.spireU.uTime.value = o.time;
    if (!this.group.visible) {
      this.hovered = -1;
      this.screen.forEach((s) => (s.v = 0));
      return;
    }
    const tmp = new Vector3();
    const fwd = new Vector3(0, 0, -1).applyQuaternion(o.cam.quaternion);
    let best = -1;
    let bestD = 1e9;
    this.spires.forEach((m, k) => {
      m.rotation.y = o.time * 0.35 + k;
      m.position.y = this.tops[k].y + 0.16 + Math.sin(o.time * 1.1 + k) * 0.02;
      m.updateMatrixWorld();
      const w = m.getWorldPosition(new Vector3());
      U.uBeacons.value[k].copy(w);
      const tip = tmp.copy(w).add(new Vector3(0, 0.42, 0)).project(o.cam);
      const toS = w.clone().sub(o.cam.position);
      const front = toS.normalize().dot(fwd);
      const sx = tip.x * 0.5 + 0.5, sy = 0.5 - tip.y * 0.5;
      const centered = Math.max(0, 1 - Math.abs(tip.x) * 1.15) * (front > 0.2 ? 1 : 0);
      this.screen[k] = {x: sx, y: sy, v: centered * o.fade, front};
      // hover: distance from pointer to the beacon column on screen
      const base = w.clone().project(o.cam);
      const dx = ((o.pointer.x - base.x) * o.res.x) / o.res.y;
      const dy = o.pointer.y - (base.y + tip.y) / 2;
      const dist = Math.hypot(dx, dy * 0.6);
      if (o.interactive && front > 0.2 && dist < 0.12 && dist < bestD) {
        best = k;
        bestD = dist;
      }
    });
    this.hovered = best;
    this.spires.forEach((m, k) => {
      this.hover[k] = damp(this.hover[k], k === best ? 1 : 0, 7, o.dt);
      (m.material as ShaderMaterial).uniforms.uHover.value = this.hover[k];
      U.uHover.value[k] = this.hover[k];
    });
  }
}
