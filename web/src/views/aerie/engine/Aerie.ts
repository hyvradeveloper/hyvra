// The aerie — the studio's namesake. ~360 gold-glass twigs fly in from the dark and weave a nest (build 0→1,
// all in the vertex shader), cradling a glass egg with a slow living light inside. At the spark the shell
// crazes with light-filled cracks and bursts.
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  LatheGeometry,
  Mesh,
  Quaternion,
  ShaderMaterial,
  Vector2,
  Vector3,
  type Texture,
} from 'three';
import {NOISE} from './shaders/common';

const rnd = (() => {
  let s = 917;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647);
})();

function tubeGrid(seg = 14, rad = 7) {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= seg; i++)
    for (let j = 0; j <= rad; j++) {
      const a = (j / rad) * Math.PI * 2;
      pos.push(i / seg, Math.cos(a), Math.sin(a));
    }
  const W = rad + 1;
  for (let i = 0; i < seg; i++)
    for (let j = 0; j < rad; j++) {
      const a = i * W + j, b = a + 1, c = a + W, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(idx);
  return g;
}

export class Aerie {
  group = new Group();
  twigU = {
    uBuild: {value: 0},
    uTime: {value: 0},
    uFade: {value: 1},
    uEgg: {value: new Vector3()},
    uEggLight: {value: 0},
    uDeep: {value: new Vector3(0.05, 0.025, 0.008)},
    uCol: {value: new Vector3(0.45, 0.27, 0.09)},
    uRim: {value: new Vector3(1.0, 0.78, 0.42)},
  };
  eggU = {
    uBg: {value: null as Texture | null},
    uRes: {value: new Vector2(1, 1)},
    uTime: {value: 0},
    uGlow: {value: 0},
    uCrack: {value: 0},
    uBurst: {value: 0},
    uFade: {value: 1},
    uCore: {value: new Vector3(1.0, 0.62, 0.25)},
  };
  private egg: Mesh;
  private twigs: InstancedMesh;

  constructor() {
    const N = 360;
    const g = tubeGrid();
    const home = new Float32Array(N * 4);
    const quat = new Float32Array(N * 4);
    const shape = new Float32Array(N * 4);
    const from = new Float32Array(N * 3);
    const q = new Quaternion();
    const X = new Vector3(1, 0, 0);
    for (let i = 0; i < N; i++) {
      const stray = i >= N - 46;
      const h = stray ? 0.75 + 0.25 * rnd() : Math.pow(rnd(), 0.72);
      const R = 0.12 + 0.44 * Math.pow(h, 0.85) + (rnd() - 0.5) * 0.05;
      const y = -0.15 + 0.25 * Math.pow(h, 1.35) + (rnd() - 0.5) * 0.03;
      const th = rnd() * Math.PI * 2;
      const radial = new Vector3(Math.cos(th), 0, Math.sin(th));
      const tangent = new Vector3(-Math.sin(th), 0, Math.cos(th));
      const tilt = (rnd() - 0.5) * (stray ? 1.6 : 0.95);
      const out = (rnd() - 0.5) * (stray ? 1.2 : 0.45) + (h < 0.15 ? 0.6 * (rnd() - 0.5) : 0);
      const dir = tangent.clone().multiplyScalar(Math.cos(tilt)).add(new Vector3(0, Math.sin(tilt), 0)).addScaledVector(radial, out).normalize();
      q.setFromUnitVectors(X, dir);
      q.multiply(new Quaternion().setFromAxisAngle(X, rnd() * Math.PI * 2));
      home.set([radial.x * R, y, radial.z * R, rnd()], i * 4);
      quat.set([q.x, q.y, q.z, q.w], i * 4);
      const L = stray ? 0.55 + 0.45 * rnd() : 0.26 + 0.38 * rnd();
      shape.set([L, 0.0055 + 0.0085 * rnd(), (rnd() - 0.5) * 0.16, Math.min(0.72, 0.62 * h + 0.12 * rnd())], i * 4);
      const fl = new Vector3(rnd() - 0.5, rnd() * 0.8 + 0.2, rnd() - 0.5).normalize().multiplyScalar(2.2 + 2.4 * rnd());
      from.set([fl.x, fl.y, fl.z], i * 3);
    }
    g.setAttribute('aHome', new InstancedBufferAttribute(home, 4));
    g.setAttribute('aQuat', new InstancedBufferAttribute(quat, 4));
    g.setAttribute('aShape', new InstancedBufferAttribute(shape, 4));
    g.setAttribute('aFrom', new InstancedBufferAttribute(from, 3));
    const twigMat = new ShaderMaterial({
      uniforms: this.twigU,
      side: DoubleSide,
      vertexShader: /* glsl */ `
        attribute vec4 aHome, aQuat, aShape;
        attribute vec3 aFrom;
        uniform float uBuild, uTime;
        varying vec3 vWorld, vN;
        varying float vU, vK, vSeed;
        vec3 qrot(vec4 q, vec3 v) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
        vec3 rotX(vec3 v, float a) { float c = cos(a), s = sin(a); return vec3(v.x, v.y * c - v.z * s, v.y * s + v.z * c); }
        void main() {
          float k = clamp((uBuild - aShape.w) / 0.28, 0.0, 1.0);
          k = 1.0 - pow(1.0 - k, 3.0);
          float u = position.x;
          float L = aShape.x;
          float r = aShape.y * (0.45 + 0.55 * sin(3.14159 * clamp(u * 0.92 + 0.04, 0.0, 1.0)));
          vec3 lp = vec3((u - 0.5) * L, aShape.z * L * sin(3.14159 * u) + position.y * r, position.z * r);
          vec3 ln = vec3(0.0, position.y, position.z);
          float spin = (1.0 - k) * 7.0 * (aHome.w - 0.5);
          lp = rotX(lp, spin);
          ln = rotX(ln, spin);
          vec3 wl = aHome.xyz + aFrom * (1.0 - k) + qrot(aQuat, lp) * mix(0.35, 1.0, k);
          vec4 wp = modelMatrix * vec4(wl, 1.0);
          vWorld = wp.xyz;
          vN = normalize(mat3(modelMatrix) * qrot(aQuat, ln));
          vU = u; vK = k; vSeed = aHome.w;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uDeep, uCol, uRim, uEgg;
        uniform float uTime, uFade, uEggLight;
        varying vec3 vWorld, vN;
        varying float vU, vK, vSeed;
        ${NOISE}
        void main() {
          if (vK < 0.01) discard;
          vec3 N = normalize(vN);
          if (!gl_FrontFacing) N = -N;
          vec3 V = normalize(cameraPosition - vWorld);
          float ndv = clamp(dot(N, V), 0.0, 1.0);
          float fres = pow(1.0 - ndv, 2.5);
          float bark = vnoise(vec2(vU * 34.0 + vSeed * 50.0, vSeed * 9.0)) * 0.6 + vnoise(vec2(vU * 120.0, vSeed * 30.0)) * 0.4;
          vec3 base = mix(uDeep, uCol, 0.3 + 0.55 * bark);
          float up = max(dot(N, vec3(0.0, 1.0, 0.0)), 0.0);
          vec3 col = base * (0.35 + 0.9 * up);
          vec3 R = reflect(-V, N);
          col += uRim * pow(max(dot(R, vec3(0.0, 1.0, 0.0)), 0.0), 18.0) * 0.55;
          col += uRim * fres * 0.75;
          float d = distance(vWorld, uEgg);
          col += uRim * uEggLight * exp(-d * 6.5) * (0.6 + 0.6 * max(dot(N, normalize(uEgg - vWorld)), 0.0));
          gl_FragColor = vec4(col * uFade * smoothstep(0.0, 0.4, vK), 1.0);
        }
      `,
    });
    this.twigs = new InstancedMesh(g, twigMat, N);
    this.twigs.frustumCulled = false;
    this.group.add(this.twigs);

    // egg: slightly pointed top, broad base
    const pts: Vector2[] = [];
    for (let i = 0; i <= 48; i++) {
      const y = -1 + (2 * i) / 48;
      const r = Math.sqrt(Math.max(0, 1 - y * y)) * (1 - 0.15 * y) * 0.105;
      pts.push(new Vector2(r, y * 0.15));
    }
    const eggMat = new ShaderMaterial({
      uniforms: this.eggU,
      vertexShader: /* glsl */ `
        varying vec3 vWorld, vN, vLocal;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorld = wp.xyz; vLocal = position;
          vN = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uBg;
        uniform vec2 uRes;
        uniform vec3 uCore;
        uniform float uTime, uGlow, uCrack, uBurst, uFade;
        varying vec3 vWorld, vN, vLocal;
        ${NOISE}
        vec3 film(float x) { return 0.55 + 0.45 * cos(6.28318 * (x + vec3(0.0, 0.31, 0.63))); }
        // cellular cracks on the shell (cylindrical cells)
        float cracks(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          float d1 = 8.0, d2 = 8.0;
          for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
            vec2 g = vec2(float(x), float(y));
            vec2 o = vec2(hash12(i + g), hash12(i + g + 17.3));
            float d = length(g + o - f);
            if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
          }
          return d2 - d1;
        }
        void main() {
          vec3 N = normalize(vN);
          vec3 V = normalize(cameraPosition - vWorld);
          float ndv = clamp(dot(N, V), 0.0, 1.0);
          float fres = pow(1.0 - ndv, 3.0);
          vec2 suv = gl_FragCoord.xy / uRes;
          vec3 nv = normalize((viewMatrix * vec4(N, 0.0)).xyz);
          vec3 bg = texture2D(uBg, suv + nv.xy * 0.05).rgb;
          // the light inside: brighter where we look through the core, slowly swirling
          float a = atan(vLocal.x, vLocal.z);
          float swirl = fbm(vec2(a * 1.5 + uTime * 0.12, vLocal.y * 9.0 - uTime * 0.2));
          float core = pow(ndv, 1.6) * (0.55 + 0.75 * swirl);
          vec3 col = bg * 0.35 + uCore * core * (0.7 + 1.6 * uGlow);
          col += film(ndv * 1.4 + vLocal.y * 3.0 + uTime * 0.03) * fres * 0.85;
          col += vec3(1.0, 0.95, 0.85) * pow(max(dot(reflect(-V, N), normalize(vec3(0.0, 1.0, 0.3))), 0.0), 40.0) * 1.5;
          float c = cracks(vec2(a * 2.2, vLocal.y * 22.0));
          float grow = smoothstep(0.0, 1.0, uCrack * 1.4 - (1.0 - smoothstep(-0.15, 0.15, vLocal.y)) * 0.4);
          float line = smoothstep(0.07, 0.0, c) * grow;
          col += vec3(1.0, 0.86, 0.6) * line * (4.0 + 10.0 * uCrack);
          col += uCore * uBurst * 6.0;
          gl_FragColor = vec4(col * uFade, 1.0);
        }
      `,
    });
    this.egg = new Mesh(new LatheGeometry(pts, 64), eggMat);
    this.egg.position.set(0, 0.0, 0);
    this.egg.rotation.z = 0.18;
    this.group.add(this.egg);

    // soft warm halo under the egg (additive disc)
    const halo = new Mesh(
      new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, -1, 1, 0, 1, -1, 0, 1]), 3)),
      new ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: AdditiveBlending,
        uniforms: {uI: this.eggU.uGlow, uFade: this.eggU.uFade},
        vertexShader: `varying vec2 vP; void main() { vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position * 0.7, 1.0); }`,
        fragmentShader: `uniform float uI, uFade; varying vec2 vP; void main() { float r = length(vP); float a = exp(-r * r * 5.0) * (0.35 + uI) * uFade; gl_FragColor = vec4(vec3(1.0, 0.62, 0.25) * a * 0.6, a); }`,
      }),
    );
    halo.position.y = -0.11;
    this.group.add(halo);
    this.group.visible = false;
  }

  update(o: {pos: Vector3; build: number; egg: number; crack: number; burst: number; fade: number; time: number; spin: number; bg: Texture; res: Vector2}) {
    this.group.visible = o.fade > 0.002;
    if (!this.group.visible) return;
    this.group.position.copy(o.pos);
    this.group.rotation.y = o.spin;
    const T = this.twigU;
    T.uBuild.value = o.build;
    T.uTime.value = o.time;
    T.uFade.value = o.fade;
    T.uEggLight.value = o.egg * (0.6 + 0.4 * Math.sin(o.time * 1.4)) + o.crack * 2 + o.burst * 4;
    this.egg.updateMatrixWorld();
    T.uEgg.value.setFromMatrixPosition(this.egg.matrixWorld);
    const E = this.eggU;
    E.uBg.value = o.bg;
    E.uRes.value.copy(o.res);
    E.uTime.value = o.time;
    E.uGlow.value = o.egg * (0.85 + 0.15 * Math.sin(o.time * 1.1)) + o.crack;
    E.uCrack.value = o.crack;
    E.uBurst.value = o.burst;
    E.uFade.value = o.fade;
    const s = Math.max(0.0001, o.egg) * (1 + o.burst * 0.15);
    this.egg.scale.setScalar(s);
    this.egg.position.y = 0.0 + 0.012 * Math.sin(o.time * 0.9);
    this.egg.visible = o.egg > 0.001 && o.burst < 0.98;
  }

  /** World position of the egg (for the beam and the camera). */
  eggWorld(out = new Vector3()) {
    return out.setFromMatrixPosition(this.egg.matrixWorld);
  }
}
