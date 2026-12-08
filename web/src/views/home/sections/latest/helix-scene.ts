// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "05 Latest" · obsidian/frontend/webgl-scenes.md

import { releaseContext } from "@/lib/scene/webgl-context";

/**
 * The helix as raw WebGL (no three.js for 36 quads): every card is a 32 × 1
 * strip on the cylinder (flat on its tangent, or bent by `BEND`), wearing its
 * poster as a texture; back faces are dropped. The geometry is the Figma CSS-3D stack — perspective 2000 from
 * the section's centre, the column tilted rotateX(−10°) rotateZ(−6°), slots
 * rotateY(−140° + 40°·i) and translateZ(R), each a `step` higher than the
 * last — so the still frame matches the design.
 */

export interface HelixGeometry {
  radius: number;
  height: number;
  /** Slot-to-slot rise, px. */
  step: number;
  /** Slot 1's centre below the pivot, px. */
  first: number;
  /** The column's pivot from the canvas top, px. */
  pivotY: number;
  /** Slots on the spiral (36; 390: 24) and the angle between two (40°; 390: 60°). */
  slots: number;
  angle: number;
  /** CSS perspective, px (Figma 2000 × the page scale — else 1920 looks deeper than 1440 ×1.333). */
  perspective: number;
}

export interface CardPose {
  /** Slot position along the helix, 0…slots (fractional while it travels). */
  slot: number;
  width: number;
  lift: number;
  scale: number;
}

const SEGMENTS = 32;
/**
 * How far a card bends round the cylinder: 0 = a flat plane on its tangent,
 * as the Figma frame draws it (CSS 3D), 1 = the full arc. The still frame
 * must match the design, so the cards are flat; raise it for the bent look.
 */
export const BEND = 0;
/** Figma: perspective 2000 on the column (design px — the caller scales it). */
export const PERSPECTIVE = 2000;
const DEG = Math.PI / 180;
const TILT_X = -10 * DEG;
const TILT_Z = -6 * DEG;

const VERT = `
attribute vec2 aUV;
uniform vec2 uRes;
uniform vec2 uOrigin;
uniform vec2 uPivot;
uniform float uR;
uniform float uW;
uniform float uH;
uniform float uTheta;
uniform float uY;
uniform mat3 uTilt;
uniform float uBend;
uniform float uPersp;
varying vec2 vUV;
varying float vFacing;
void main() {
  float off = (aUV.x - 0.5) * uW;
  float phi = uTheta + off / uR;
  vec3 arc = vec3(uR * sin(phi), 0.0, uR * cos(phi));
  vec3 flatP = vec3(uR * sin(uTheta) + off * cos(uTheta), 0.0, uR * cos(uTheta) - off * sin(uTheta));
  vec3 p = mix(flatP, arc, uBend);
  p.y = uY + (aUV.y - 0.5) * uH;
  p = uTilt * p;
  vec3 n = uTilt * normalize(mix(vec3(sin(uTheta), 0.0, cos(uTheta)), vec3(sin(phi), 0.0, cos(phi)), uBend));
  float w = uPersp / (uPersp - p.z);
  vec2 s = uOrigin + (uPivot + p.xy - uOrigin) * w;
  gl_Position = vec4(s.x / uRes.x * 2.0 - 1.0, 1.0 - s.y / uRes.y * 2.0, -p.z / (uR * 4.0 + 400.0), 1.0);
  vUV = aUV;
  // Facing: the normal against the ray from the eye to the point.
  vec3 eye = vec3(uOrigin - uPivot, uPersp);
  vFacing = dot(n, eye - p);
}`;

const FRAG = `
precision mediump float;
uniform sampler2D uTex;
uniform float uAlpha;
varying vec2 vUV;
varying float vFacing;
void main() {
  if (vFacing <= 0.0) discard;
  vec4 c = texture2D(uTex, vUV);
  if (c.a < 0.01) discard;
  gl_FragColor = c * uAlpha;
}`;

/** Rx(−10°)·Rz(−6°) in the page's y-down space (CSS rotate order). */
const tiltMatrix = (): number[] => {
  const cx = Math.cos(TILT_X), sx = Math.sin(TILT_X);
  const cz = Math.cos(TILT_Z), sz = Math.sin(TILT_Z);
  // Rz = [cz -sz 0; sz cz 0; 0 0 1], Rx = [1 0 0; 0 cx -sx; 0 sx cx] (y' = y cos − z sin)
  const rz = [cz, -sz, 0, sz, cz, 0, 0, 0, 1];
  const rx = [1, 0, 0, 0, cx, -sx, 0, sx, cx];
  const m = new Array(9).fill(0);
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) m[r * 3 + c] += rx[r * 3 + k] * rz[k * 3 + c];
  return m;
};
const TILT = tiltMatrix();
/** Column-major for uniformMatrix3fv. */
const TILT_GL = new Float32Array([TILT[0], TILT[3], TILT[6], TILT[1], TILT[4], TILT[7], TILT[2], TILT[5], TILT[8]]);

const tilt = (x: number, y: number, z: number): [number, number, number] => [
  TILT[0] * x + TILT[1] * y + TILT[2] * z,
  TILT[3] * x + TILT[4] * y + TILT[5] * z,
  TILT[6] * x + TILT[7] * y + TILT[8] * z,
];

/** Slot angle (rad) and centre y (px from the pivot, y down). */
export const slotPlace = (slot: number, spin: number, g: HelixGeometry) => ({
  theta: (-140 + g.angle * slot) * DEG + spin,
  y: g.first - g.step * slot,
});

/** Fade a card in / out at the helix's ends, where it wraps round. */
export const endFade = (slot: number, slots: number) => {
  // The wrap (last slot → 0) happens behind the column; a short fade covers it anyway.
  const a = Math.min(1, (slot + 0.5) / 0.5);
  const b = Math.min(1, (slots - 0.5 - slot) / 0.5);
  return Math.max(0, Math.min(a, b));
};

export interface HelixScene {
  canvas: HTMLCanvasElement;
  gl: WebGLRenderingContext;
  frames: () => number;
  resize: (width: number, height: number, dpr: number) => void;
  setTextures: (canvases: HTMLCanvasElement[]) => void;
  draw: (poses: CardPose[], spin: number, cardHeight: number, geometry: HelixGeometry) => void;
  /** The card under (x, y) css px, or −1. */
  pick: (x: number, y: number, poses: CardPose[], spin: number, cardHeight: number, geometry: HelixGeometry) => number;
  dispose: () => void;
}

export const createHelixScene = (canvas: HTMLCanvasElement): HelixScene => {
  const gl = canvas.getContext("webgl", { antialias: true, alpha: true, premultipliedAlpha: true });
  if (!gl) throw new Error("WebGL unavailable");
  // Objects made before a loss don't belong to a restored context: deleting
  // them there only logs INVALID_OPERATION.
  let stale = false;
  canvas.addEventListener("webglcontextlost", () => (stale = true));

  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
    return s;
  };
  const program = gl.createProgram()!;
  gl.attachShader(program, shader(gl.VERTEX_SHADER, VERT));
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAG));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link");
  gl.useProgram(program);

  // A 33 × 2 strip of (u, v), drawn as a triangle strip.
  const uv: number[] = [];
  for (let i = 0; i <= SEGMENTS; i++) {
    const u = i / SEGMENTS;
    uv.push(u, 0, u, 1);
  }
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uv), gl.STATIC_DRAW);
  const aUV = gl.getAttribLocation(program, "aUV");
  gl.enableVertexAttribArray(aUV);
  gl.vertexAttribPointer(aUV, 2, gl.FLOAT, false, 0, 0);

  const u = (name: string) => gl.getUniformLocation(program, name);
  const U = {
    res: u("uRes"),
    origin: u("uOrigin"),
    pivot: u("uPivot"),
    r: u("uR"),
    w: u("uW"),
    h: u("uH"),
    theta: u("uTheta"),
    y: u("uY"),
    tilt: u("uTilt"),
    alpha: u("uAlpha"),
    bend: u("uBend"),
    persp: u("uPersp"),
    tex: u("uTex"),
  };
  gl.uniformMatrix3fv(U.tilt, false, TILT_GL);
  gl.uniform1f(U.bend, BEND);
  gl.uniform1i(U.tex, 0);
  // No depth test: neighbouring cards overlap on the same cylinder (390: a
  // 120 card spans 49° of a 40° step), so equal depths would fight. Cards are
  // drawn back to front by their centre's depth instead.
  gl.disable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);

  let textures: WebGLTexture[] = [];
  let cssW = 1;
  let cssH = 1;
  let frameCount = 0;

  const setTextures = (canvases: HTMLCanvasElement[]) => {
    textures.forEach((t) => gl.deleteTexture(t));
    textures = canvases.map((c) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    });
  };

  const resize = (width: number, height: number, dpr: number) => {
    const w = Math.max(1, Math.round(width * dpr));
    const h = Math.max(1, Math.round(height * dpr));
    cssW = width;
    cssH = height;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
  };

  const draw: HelixScene["draw"] = (poses, spin, cardHeight, g) => {
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(U.res, cssW, cssH);
    // Perspective origin = the frame's centre (design height), not the canvas's:
    // the block may run taller than the frame (1440) without the spiral changing.
    gl.uniform2f(U.origin, cssW / 2, g.height / 2);
    gl.uniform1f(U.persp, g.perspective);
    gl.uniform2f(U.pivot, cssW / 2, g.pivotY);
    gl.activeTexture(gl.TEXTURE0);
    const order = poses
      .map((pose, k) => {
        const { theta, y } = slotPlace(pose.slot, spin, g);
        return { k, z: tilt(Math.sin(theta) * g.radius, y, Math.cos(theta) * (g.radius + pose.lift))[2] };
      })
      .sort((a, b) => a.z - b.z);
    order.forEach(({ k }) => {
      const pose = poses[k];
      const alpha = endFade(pose.slot, g.slots);
      if (alpha <= 0 || !textures[k]) return;
      const { theta, y } = slotPlace(pose.slot, spin, g);
      const r = g.radius + pose.lift;
      gl.uniform1f(U.r, r);
      gl.uniform1f(U.w, pose.width * pose.scale);
      gl.uniform1f(U.h, cardHeight * pose.scale);
      gl.uniform1f(U.theta, theta);
      gl.uniform1f(U.y, y);
      gl.uniform1f(U.alpha, alpha);
      gl.bindTexture(gl.TEXTURE_2D, textures[k]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, (SEGMENTS + 1) * 2);
    });
    frameCount++;
  };

  /** Project a card-local (u, v) to css px; null when it faces away. */
  const project = (u: number, v: number, pose: CardPose, spin: number, cardHeight: number, g: HelixGeometry) => {
    const { theta, y } = slotPlace(pose.slot, spin, g);
    const r = g.radius + pose.lift;
    const off = (u - 0.5) * pose.width * pose.scale;
    const phi = theta + off / r;
    const fx = r * Math.sin(theta) + off * Math.cos(theta);
    const fz = r * Math.cos(theta) - off * Math.sin(theta);
    const x0 = fx + (r * Math.sin(phi) - fx) * BEND;
    const z0 = fz + (r * Math.cos(phi) - fz) * BEND;
    const [px, py, pz] = tilt(x0, y + (v - 0.5) * cardHeight * pose.scale, z0);
    const w = g.perspective / (g.perspective - pz);
    return { x: cssW / 2 + (cssW / 2 + px - cssW / 2) * w, y: g.height / 2 + (g.pivotY + py - g.height / 2) * w, z: pz };
  };

  const inside = (x: number, y: number, poly: { x: number; y: number }[]) => {
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
    }
    return hit;
  };

  const pick: HelixScene["pick"] = (x, y, poses, spin, cardHeight, g) => {
    let best = -1;
    let bestZ = -Infinity;
    poses.forEach((pose, k) => {
      if (endFade(pose.slot, g.slots) < 0.5) return;
      const { theta } = slotPlace(pose.slot, spin, g);
      const [, , nz] = tilt(Math.sin(theta), 0, Math.cos(theta));
      if (nz <= 0.15) return;
      const poly: { x: number; y: number; z: number }[] = [];
      for (let i = 0; i <= 4; i++) poly.push(project(i / 4, 0, pose, spin, cardHeight, g));
      for (let i = 4; i >= 0; i--) poly.push(project(i / 4, 1, pose, spin, cardHeight, g));
      if (!inside(x, y, poly)) return;
      const z = poly.reduce((s, p) => s + p.z, 0) / poly.length;
      if (z > bestZ) {
        bestZ = z;
        best = k;
      }
    });
    return best;
  };

  return {
    canvas,
    gl,
    frames: () => frameCount,
    resize,
    setTextures,
    draw,
    pick,
    dispose: () => {
      if (!stale && !gl.isContextLost()) {
        textures.forEach((t) => gl.deleteTexture(t));
        gl.deleteBuffer(buf);
        gl.deleteProgram(program);
      }
      releaseContext(gl);
    },
  };
};
