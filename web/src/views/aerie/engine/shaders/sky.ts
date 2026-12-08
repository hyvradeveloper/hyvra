// The whole environment in one fullscreen pass: graded sky, sun + 22° halo + sun dogs, the pixel-eye sun emblem,
// a sea of clouds far below (parallax from the camera's travel), stars, the night light-beam, aurora curtains,
// ridgelines and the frozen lake base. Rendered to a texture the glass refracts.
import {Matrix4, ShaderMaterial, Vector2, Vector3} from 'three';
import {FULLSCREEN_VERT, NOISE} from './common';

export function skyMaterial() {
  return new ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uInvProj: {value: new Matrix4()},
      uCamWorld: {value: new Matrix4()},
      uCamPos: {value: new Vector3()},
      uRes: {value: new Vector2(1, 1)},
      uTime: {value: 0},
      uTop: {value: new Vector3()},
      uMid: {value: new Vector3()},
      uHor: {value: new Vector3()},
      uSunDir: {value: new Vector3(0, 0.3, 1).normalize()},
      uSunCol: {value: new Vector3(1, 1, 1)},
      uSunSize: {value: 1},
      uSunI: {value: 1},
      uHalo: {value: 1},
      uEmblem: {value: 0},
      uClouds: {value: 1},
      uCloudLit: {value: new Vector3(1, 1, 1)},
      uCloudShade: {value: new Vector3(0.6, 0.7, 0.8)},
      uStars: {value: 0},
      uBeam: {value: 0},
      uBeamCol: {value: new Vector3(1, 0.8, 0.5)},
      uBeamY: {value: 0.5},
      uBeamX: {value: 0.5},
      uAurora: {value: 0},
      uMountains: {value: 0},
      uLake: {value: 0},
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform mat4 uInvProj, uCamWorld;
      uniform vec3 uCamPos, uTop, uMid, uHor, uSunDir, uSunCol, uCloudLit, uCloudShade, uBeamCol;
      uniform vec2 uRes;
      uniform float uTime, uSunSize, uSunI, uHalo, uEmblem, uClouds, uStars, uBeam, uBeamY, uBeamX, uAurora, uMountains, uLake;
      varying vec2 vUv;
      ${NOISE}
      vec3 spectral(float x) { return 0.5 + 0.5 * cos(6.28318 * (x + vec3(0.0, 0.33, 0.67))); }
      // 7×7 pixel eye — the studio mark (rows top→bottom, bit 6 = left)
      float emblemBit(vec2 c) {
        int x = int(c.x), y = int(c.y);
        if (x < 0 || x > 6 || y < 0 || y > 6) return 0.0;
        int row = y == 0 || y == 6 ? 28 : y == 1 || y == 5 ? 34 : y == 3 ? 93 : 73;
        return float((row >> (6 - x)) & 1);
      }
      void main() {
        vec2 ndc = vUv * 2.0 - 1.0;
        vec4 vp = uInvProj * vec4(ndc, 1.0, 1.0);
        vec3 rd = normalize(mat3(uCamWorld) * normalize(vp.xyz / vp.w));
        float e = rd.y;
        float aspect = uRes.x / uRes.y;

        // ── graded sky ──
        vec3 sky = mix(uHor, uMid, smoothstep(-0.03, 0.2, e));
        sky = mix(sky, uTop, smoothstep(0.16, 0.9, e));
        vec3 below = mix(uHor, uMid, 0.25) * 0.94;
        sky = mix(sky, below, smoothstep(0.0, -0.25, e));

        // ── sun, glow, 22° halo, sun dogs ──
        float cs = dot(rd, uSunDir);
        float ang = acos(clamp(cs, -1.0, 1.0));
        float r0 = 0.05 * uSunSize;
        float glow = exp(-ang * 3.2) * 0.07 + exp(-ang * 9.0) * 0.22 + exp(-ang * 30.0) * 0.75;
        sky += uSunCol * glow * uSunI;
        vec3 sx = normalize(cross(uSunDir, vec3(0.0, 1.0, 0.0)));
        vec3 sy = cross(sx, uSunDir);
        vec2 q = vec2(dot(rd, sx), dot(rd, sy)) / r0;
        float disc = smoothstep(1.0, 0.82, length(q));
        vec2 pc = floor((q / 1.25 * 0.5 + 0.5) * 7.0);
        vec2 pf = fract((q / 1.25 * 0.5 + 0.5) * 7.0);
        float px = emblemBit(vec2(pc.x, 6.0 - pc.y)) * smoothstep(0.0, 0.08, pf.x) * smoothstep(1.0, 0.92, pf.x) * smoothstep(0.0, 0.08, pf.y) * smoothstep(1.0, 0.92, pf.y);
        float shape = mix(disc, px, uEmblem);
        sky += uSunCol * shape * uSunI * 7.0;
        float hr = 0.384;
        float ring = exp(-pow((ang - hr) / 0.02, 2.0));
        vec3 halo = mix(vec3(1.0), spectral((ang - hr) * 10.0 + 0.05), 0.5) * ring * 0.12 + vec3(1.0, 0.96, 0.92) * exp(-pow((ang - hr - 0.03) / 0.08, 2.0)) * 0.035;
        // sun dogs on the parhelic circle
        for (int k = 0; k < 2; k++) {
          float sgn = k == 0 ? 1.0 : -1.0;
          float ca = cos(hr * 1.08), sa = sin(hr * 1.08) * sgn;
          vec3 dog = vec3(uSunDir.x * ca + uSunDir.z * sa, uSunDir.y, -uSunDir.x * sa + uSunDir.z * ca);
          vec3 dd = rd - dog;
          float spot = exp(-(dd.x * dd.x + dd.z * dd.z) / 0.0006 - dd.y * dd.y / 0.0025);
          halo += mix(vec3(1.0, 0.9, 0.8), spectral(dot(dd, sx) * sgn * 14.0), 0.6) * spot * 0.5;
        }
        sky += halo * uHalo * uSunI;

        // ── sea of clouds far below ──
        if (e < 0.0 && uClouds > 0.001) {
          float H = 26.0;
          float tt = H / max(-e, 0.015);
          vec2 p = (uCamPos.xz + rd.xz * tt) * 0.016 + vec2(uTime * 0.004, uTime * 0.0015);
          float d1 = fbm(p);
          float d2 = fbm(p * 2.6 + 4.3);
          float dens = d1 * 0.78 + d2 * 0.34;
          float cov = smoothstep(0.44, 0.74, dens);
          // billow lighting: the side of each cloud facing the sun is lit, the far side falls into blue shade
          float dl = fbm(p + normalize(uSunDir.xz + 1e-4) * 0.08) * 0.78 + d2 * 0.34;
          float lit = clamp(0.55 + (dens - dl) * 6.0, 0.0, 1.0);
          float top = smoothstep(0.5, 0.95, dens);
          vec3 cc = mix(uCloudShade, uCloudLit, clamp(0.15 + 0.55 * lit + 0.35 * top, 0.0, 1.0));
          cc += uSunCol * pow(max(dot(normalize(vec3(rd.x, 0.0, rd.z)), normalize(vec3(uSunDir.x, 0.0, uSunDir.z))), 0.0), 6.0) * 0.08 * uSunI;
          float fog = 1.0 - exp(-tt * 0.003);
          vec3 deck = mix(mix(uCloudShade, below, 0.5) * 0.82, cc, cov);
          sky = mix(sky, mix(deck, uHor, fog * 0.92), uClouds * (1.0 - fog * 0.1));
        }

        // ── stars ──
        if (uStars > 0.001 && e > -0.05) {
          vec3 sd = rd * 170.0;
          vec3 cell = floor(sd);
          vec3 f = fract(sd) - 0.5;
          float h = hash13(cell);
          float st = step(0.982, h) * smoothstep(0.42, 0.0, length(f));
          float tw = 0.65 + 0.35 * sin(uTime * (2.0 + h * 6.0) + h * 80.0);
          sky += vec3(0.85, 0.92, 1.0) * st * tw * uStars * (0.4 + 2.0 * fract(h * 37.0)) * smoothstep(-0.05, 0.15, e);
        }

        // ── light beam (night chapters): a narrow shaft + soft halo around the subject ──
        if (uBeam > 0.001) {
          float bx = (vUv.x - uBeamX) * aspect;
          float shaft = exp(-bx * bx / 0.0011) * smoothstep(uBeamY - 0.05, 1.0, vUv.y);
          float wide = exp(-bx * bx / 0.04) * 0.16 * smoothstep(uBeamY - 0.3, 1.0, vUv.y);
          float rad = exp(-length(vec2(bx, (vUv.y - uBeamY) * 0.9)) * 3.0);
          float dust = vnoise(vec2(bx * 40.0, vUv.y * 6.0 - uTime * 0.25));
          sky += uBeamCol * uBeam * (shaft * (0.35 + 0.35 * dust) + wide * (0.6 + 0.4 * dust) + rad * 0.42);
        }

        // ── aurora + ridgelines + frozen lake (finale) ──
        float az = atan(rd.x, rd.z);
        if (uAurora > 0.001 && e > -0.02) {
          vec3 acol = vec3(0.0);
          for (int i = 0; i < 3; i++) {
            float fi = float(i);
            float base = 0.11 + 0.075 * fi + 0.05 * sin(az * 1.6 + fi * 2.1 + uTime * 0.05) + 0.05 * (vnoise(vec2(az * 3.0 + fi * 5.0, uTime * 0.03)) - 0.5);
            float h = e - base;
            float curtain = smoothstep(-0.012, 0.004, h) * exp(-max(h, 0.0) * (8.0 - fi * 2.0));
            float rays = pow(vnoise(vec2(az * 48.0 + fi * 17.0 + uTime * 0.22, e * 1.5 - uTime * 0.08)), 2.0) * 1.5 + 0.2;
            float fold = 0.55 + 0.45 * sin(az * 7.0 + fi * 3.0 + uTime * 0.18 + vnoise(vec2(az * 2.0, uTime * 0.05)) * 3.0);
            vec3 c = mix(vec3(0.16, 1.0, 0.62), vec3(0.5, 0.28, 1.0), smoothstep(0.0, 0.22 + fi * 0.05, h));
            acol += c * curtain * rays * fold * (1.0 - fi * 0.22);
          }
          sky += acol * uAurora * 1.1 + vec3(0.02, 0.12, 0.09) * uAurora * exp(-max(e, 0.0) * 5.0);
        }
        if (uMountains > 0.001) {
          float far = 0.035 + 0.075 * pow(fbm(vec2(az * 1.8 + 3.0, 1.3)), 1.7);
          float near = 0.01 + 0.06 * pow(fbm(vec2(az * 3.4 + 11.0, 7.1)), 1.5) - 0.01;
          float mFar = smoothstep(far + 0.002, far - 0.002, e) * step(0.0, e);
          float mNear = smoothstep(near + 0.002, near - 0.002, e) * step(0.0, e);
          vec3 rock = vec3(0.01, 0.025, 0.035);
          float snowF = smoothstep(far - 0.03, far - 0.004, e) * (0.5 + 0.5 * vnoise(vec2(az * 90.0, e * 140.0)));
          float snowN = smoothstep(near - 0.025, near - 0.003, e) * (0.4 + 0.6 * vnoise(vec2(az * 140.0, e * 200.0)));
          vec3 farC = mix(mix(uHor, rock, 0.55), vec3(0.35, 0.75, 0.65), snowF * 0.35 * (0.4 + uAurora));
          vec3 nearC = mix(rock * 0.6, vec3(0.3, 0.7, 0.6), snowN * 0.3 * (0.4 + uAurora));
          sky = mix(sky, farC, mFar * uMountains);
          sky = mix(sky, nearC, mNear * uMountains);
        }
        if (uLake > 0.001 && e < 0.0) {
          vec3 ice = mix(vec3(0.005, 0.02, 0.025), vec3(0.03, 0.08, 0.08), vnoise(vec2(rd.x / max(-e, 0.02) * 2.0, 1.0 / max(-e, 0.02) * 0.5)));
          sky = mix(sky, ice, uLake);
        }
        gl_FragColor = vec4(sky, 1.0);
      }
    `,
  });
}
