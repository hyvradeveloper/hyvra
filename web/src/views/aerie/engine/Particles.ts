// One drifting particle field that follows the camera through a wrapped box: champagne dust in the day,
// slow glitter falling through the light beam at night, fine snow in the aurora finale.
import {AdditiveBlending, BufferAttribute, BufferGeometry, Points, ShaderMaterial, Vector3} from 'three';

export class Particles {
  points: Points;
  mat: ShaderMaterial;
  constructor(count = 1400) {
    const g = new BufferGeometry();
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      pos.set([Math.random(), Math.random(), Math.random()], i * 3);
      seed.set([Math.random(), Math.random(), Math.random(), Math.random()], i * 4);
    }
    g.setAttribute('position', new BufferAttribute(pos, 3));
    g.setAttribute('aSeed', new BufferAttribute(seed, 4));
    this.mat = new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      uniforms: {
        uCam: {value: new Vector3()},
        uTime: {value: 0},
        uPix: {value: 1},
        uColor: {value: new Vector3(1, 0.95, 0.85)},
        uAlpha: {value: 0.5},
        uFall: {value: 0},
        uBox: {value: new Vector3(9, 6, 12)},
        uSize: {value: 0.02},
        uTwinkle: {value: 1},
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform vec3 uCam, uBox;
        uniform float uTime, uPix, uFall, uSize;
        varying float vA;
        varying vec4 vSeed;
        void main() {
          vec3 p = position * uBox;
          p.y -= uTime * uFall * (0.4 + aSeed.x);
          p.x += sin(uTime * 0.25 + aSeed.y * 6.28) * 0.25;
          p.z += cos(uTime * 0.2 + aSeed.z * 6.28) * 0.2;
          vec3 rel = mod(p - uCam, uBox) - uBox * 0.5;
          rel.z += uBox.z * 0.5 - 0.4;
          vec3 wp = uCam + rel;
          vec4 mv = viewMatrix * vec4(wp, 1.0);
          gl_Position = projectionMatrix * mv;
          float d = -mv.z;
          gl_PointSize = uSize * (0.4 + 1.6 * aSeed.w * aSeed.w) * uPix / max(d, 0.1);
          vA = smoothstep(0.3, 1.2, d) * (1.0 - smoothstep(uBox.z * 0.6, uBox.z * 0.95, d));
          vSeed = aSeed;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uAlpha, uTime, uTwinkle;
        varying float vA;
        varying vec4 vSeed;
        void main() {
          vec2 c = gl_PointCoord - 0.5;
          float r = length(c);
          float core = smoothstep(0.5, 0.0, r);
          float glint = pow(max(0.0, 1.0 - abs(c.x) * 9.0), 4.0) * pow(max(0.0, 1.0 - abs(c.y) * 2.2), 2.0) + pow(max(0.0, 1.0 - abs(c.y) * 9.0), 4.0) * pow(max(0.0, 1.0 - abs(c.x) * 2.2), 2.0);
          float tw = mix(1.0, 0.5 + 0.5 * sin(uTime * (1.5 + vSeed.z * 4.0) + vSeed.y * 30.0), uTwinkle);
          float a = (core * core + glint * 0.35 * step(0.85, vSeed.w)) * vA * uAlpha * tw;
          gl_FragColor = vec4(uColor * a, a);
        }
      `,
    });
    this.points = new Points(g, this.mat);
    this.points.frustumCulled = false;
  }
}
