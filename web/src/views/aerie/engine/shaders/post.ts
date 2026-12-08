import {ShaderMaterial, Vector2, type Texture} from 'three';
import {FULLSCREEN_VERT, NOISE} from './common';

/** 13-tap downsample (Jimenez/CoD). First pass applies a soft threshold + Karis average against fireflies. */
export function downMaterial() {
  return new ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {uTex: {value: null as Texture | null}, uTexel: {value: new Vector2()}, uFirst: {value: 0}, uThreshold: {value: 1.0}},
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uTex; uniform vec2 uTexel; uniform float uFirst, uThreshold;
      varying vec2 vUv;
      vec3 s(vec2 o) { return min(max(texture2D(uTex, vUv + o * uTexel).rgb, vec3(0.0)), vec3(64.0)); }
      float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
      vec3 k(vec3 c) { return c / (1.0 + lum(c)); }
      void main() {
        vec3 a = s(vec2(-2, 2)), b = s(vec2(0, 2)), c = s(vec2(2, 2));
        vec3 d = s(vec2(-2, 0)), e = s(vec2(0, 0)), f = s(vec2(2, 0));
        vec3 g = s(vec2(-2, -2)), h = s(vec2(0, -2)), i = s(vec2(2, -2));
        vec3 j = s(vec2(-1, 1)), l = s(vec2(1, 1)), m = s(vec2(-1, -1)), n = s(vec2(1, -1));
        vec3 col;
        if (uFirst > 0.5) {
          vec3 g1 = (a + b + d + e) * 0.25, g2 = (b + c + e + f) * 0.25, g3 = (d + e + g + h) * 0.25, g4 = (e + f + h + i) * 0.25, g5 = (j + l + m + n) * 0.25;
          float w1 = 0.125 / (1.0 + lum(g1)), w2 = 0.125 / (1.0 + lum(g2)), w3 = 0.125 / (1.0 + lum(g3)), w4 = 0.125 / (1.0 + lum(g4)), w5 = 0.5 / (1.0 + lum(g5));
          col = (g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4 + g5 * w5) / (w1 + w2 + w3 + w4 + w5);
          float br = max(col.r, max(col.g, col.b));
          float soft = clamp(br - uThreshold + 0.5, 0.0, 1.0);
          soft = soft * soft / 2.0;
          col *= max(soft, br - uThreshold) / max(br, 1e-4);
        } else {
          col = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + l + m + n) * 0.125;
        }
        gl_FragColor = vec4(max(col, 0.0), 1.0);
      }
    `,
  });
}

/** 3×3 tent upsample, blended additively onto the next larger mip. */
export function upMaterial() {
  return new ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    transparent: true,
    blending: 2, // AdditiveBlending
    uniforms: {uTex: {value: null as Texture | null}, uTexel: {value: new Vector2()}, uRadius: {value: 1}},
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D uTex; uniform vec2 uTexel; uniform float uRadius;
      varying vec2 vUv;
      void main() {
        vec2 o = uTexel * uRadius;
        vec3 c = texture2D(uTex, vUv).rgb * 4.0;
        c += (texture2D(uTex, vUv + vec2(-o.x, 0)).rgb + texture2D(uTex, vUv + vec2(o.x, 0)).rgb + texture2D(uTex, vUv + vec2(0, -o.y)).rgb + texture2D(uTex, vUv + vec2(0, o.y)).rgb) * 2.0;
        c += texture2D(uTex, vUv + vec2(-o.x, -o.y)).rgb + texture2D(uTex, vUv + vec2(o.x, -o.y)).rgb + texture2D(uTex, vUv + vec2(-o.x, o.y)).rgb + texture2D(uTex, vUv + vec2(o.x, o.y)).rgb;
        gl_FragColor = vec4(c / 16.0, 1.0);
      }
    `,
  });
}

/** Final: lake reflection, bloom, the golden iris, tone-map (Khronos neutral), vignette, grain, sRGB. */
export function compositeMaterial() {
  return new ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uScene: {value: null as Texture | null},
      uBloom: {value: null as Texture | null},
      uRes: {value: new Vector2(1, 1)},
      uTime: {value: 0},
      uBloomI: {value: 0.9},
      uExposure: {value: 1},
      uGrain: {value: 0.04},
      uLake: {value: 0},
      uHorizon: {value: 0.32},
      uIris: {value: 0},
      uIrisC: {value: new Vector2(0.5, 0.5)},
      uIrisR: {value: 0.1},
      uPupil: {value: 0.32},
      uFlash: {value: 0},
      uVignette: {value: 0.22},
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D uScene, uBloom;
      uniform vec2 uRes, uIrisC;
      uniform float uTime, uBloomI, uExposure, uGrain, uLake, uHorizon, uIris, uIrisR, uPupil, uFlash, uVignette;
      varying vec2 vUv;
      ${NOISE}
      vec3 neutral(vec3 c) {
        float x = min(c.r, min(c.g, c.b));
        float off = x < 0.08 ? x - 6.25 * x * x : 0.04;
        c -= off;
        float peak = max(c.r, max(c.g, c.b));
        const float sc = 0.76;
        if (peak < sc) return c;
        const float d = 1.0 - sc;
        float np = 1.0 - d * d / (peak + d - sc);
        c *= np / peak;
        float g = 1.0 - 1.0 / (0.15 * (peak - np) + 1.0);
        return mix(c, vec3(np), g);
      }
      vec3 toSrgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
      void main() {
        vec2 uv = vUv;
        float aspect = uRes.x / uRes.y;
        // gentle radial chromatic aberration toward the corners
        vec2 dc = uv - 0.5;
        float ca = dot(dc, dc) * 0.006;
        vec3 col = vec3(texture2D(uScene, uv - dc * ca).r, texture2D(uScene, uv).g, texture2D(uScene, uv + dc * ca).b);
        vec3 bloom = texture2D(uBloom, uv).rgb;
        if (uLake > 0.001 && uv.y < uHorizon) {
          float dy = uHorizon - uv.y;
          float ripple = (vnoise(vec2(uv.x * 30.0, dy * 160.0 - uTime * 0.3)) - 0.5) * 0.006 * (0.3 + dy * 4.0);
          vec2 r = vec2(uv.x + ripple, uHorizon + dy * 0.98);
          vec3 refl = (texture2D(uScene, r).rgb * 0.5 + texture2D(uScene, r + vec2(0.0, 0.006)).rgb * 0.3 + texture2D(uScene, r + vec2(0.0, 0.016)).rgb * 0.2);
          refl += texture2D(uBloom, r).rgb * uBloomI * 0.9;
          float k = uLake * mix(0.92, 0.42, smoothstep(0.0, 0.5, dy));
          float streak = vnoise(vec2(uv.x * 4.0, dy * 90.0));
          col = mix(col, refl * vec3(0.72, 0.86, 0.9) * (0.8 + 0.3 * streak), k);
          bloom *= 1.0 - k * 0.6;
        }
        col += bloom * uBloomI;
        // ── the eagle's eye (footer) ──
        if (uIris > 0.001) {
          vec2 d = (uv - uIrisC) * vec2(aspect, 1.0) + vec2(1e-5, 0.0);
          float r = length(d) / uIrisR;
          float a = atan(d.y, d.x);
          float fib = vnoise(vec2(a * 9.0, r * 2.2)) * 0.45 + vnoise(vec2(a * 42.0, r * 7.0 - uTime * 0.04)) * 0.35 + vnoise(vec2(a * 120.0, r * 3.0)) * 0.2;
          vec3 iris = mix(vec3(0.42, 0.16, 0.015), vec3(1.25, 0.72, 0.16), fib);
          iris = mix(iris, vec3(1.35, 0.95, 0.42), smoothstep(uPupil + 0.2, uPupil + 0.03, r) * 0.55);
          iris = mix(iris, vec3(0.03, 0.12, 0.11), smoothstep(0.8, 1.0, r) * 0.85);
          iris *= 1.0 - 0.35 * smoothstep(0.55, 1.0, r) * (0.5 + 0.5 * sin(a * 3.0 + fib * 6.0));
          iris = mix(iris, vec3(0.0), smoothstep(uPupil + 0.012, uPupil - 0.012, r));
          iris += vec3(1.0) * exp(-pow(length(d / uIrisR - vec2(-0.3, 0.34)) / 0.08, 2.0)) * 1.6;
          iris += vec3(0.7, 0.9, 1.0) * exp(-pow(length(d / uIrisR - vec2(0.24, -0.2)) / 0.03, 2.0)) * 0.6;
          float inside = smoothstep(1.06, 0.98, r);
          vec3 outside = col * mix(1.0, 0.04, smoothstep(0.55, 1.0, uIris));
          col = mix(outside, iris, inside * smoothstep(0.0, 0.25, uIris));
        }
        col *= uExposure;
        col = neutral(col);
        float vig = smoothstep(1.15, 0.3, length(dc * vec2(aspect * 0.8, 1.0)));
        col *= mix(1.0 - uVignette, 1.0, vig);
        col = toSrgb(clamp(col, 0.0, 1.0));
        col += (hash12(uv * uRes + fract(uTime * 13.7) * 91.0) - 0.5) * uGrain;
        col += uFlash;
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
}

/** Copies the sky texture behind everything in the main pass. */
export function backdropMaterial() {
  return new ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {uTex: {value: null as Texture | null}},
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `uniform sampler2D uTex; varying vec2 vUv; void main() { gl_FragColor = vec4(texture2D(uTex, vUv).rgb, 1.0); }`,
  });
}
