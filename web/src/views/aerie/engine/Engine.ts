import {
  BufferAttribute,
  BufferGeometry,
  DepthTexture,
  Euler,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  Mesh,
  NearestFilter,
  OrthographicCamera,
  PerspectiveCamera,
  Quaternion,
  RGBAFormat,
  Scene,
  UnsignedIntType,
  Vector2,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
  type ShaderMaterial,
  type Material,
  InstancedMesh,
} from 'three';
import {store} from '../store';
import {SCENE_DEVICE, sceneResolution} from './device';
import {watchContext} from '@/lib/scene/webgl-context';
import {Aerie} from './Aerie';
import {NEST, orbitCamera} from './director';
import {Eagle} from './eagle/Eagle';
import {clamp, damp, easeInOutCubic, lerp, smooth, TAU} from './math';
import {Particles} from './Particles';
import {backdropMaterial, compositeMaterial, downMaterial, upMaterial} from './shaders/post';
import {skyMaterial} from './shaders/sky';
import {Summits} from './Summits';
import {sample, SUMMIT_T, type Shot} from './timeline';

const INTRO_S = SCENE_DEVICE.introSeconds;
const CALL_S = 2.8;

function fsTriangle() {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2));
  return g;
}

export class Engine {
  renderer: WebGLRenderer;
  camera = new PerspectiveCamera(40, 1, 0.01, 400);
  private ortho = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private tri = fsTriangle();
  private quad: Mesh;
  private quadScene = new Scene();
  private main = new Scene(); // backdrop + aerie + terrain
  private birdScene = new Scene(); // the eagle (rendered in three passes)
  private fx = new Scene(); // additive particles, last
  private sky = skyMaterial();
  private backdrop = backdropMaterial();
  private down = downMaterial();
  private up = upMaterial();
  private comp = compositeMaterial();
  private bgRT: WebGLRenderTarget;
  private peelRT: WebGLRenderTarget;
  private backRT: WebGLRenderTarget;
  private mainRT: WebGLRenderTarget;
  private mips: WebGLRenderTarget[] = [];
  eagle: Eagle;
  aerie = new Aerie();
  summits = new Summits();
  private particles = new Particles();

  private size = new Vector2(1, 1);
  private res = new Vector2(1, 1);
  private pointer = new Vector2();
  private pointerS = new Vector2();
  private targetT = 0;
  t = 0;
  private lastT = 0;
  private speed = 0;
  private time = 0;
  private phase = 0;
  private started = false;
  private introAt = -1;
  private callAt = -100;
  private raf = 0;
  private last = performance.now();
  private paused = false;
  private disposed = false;
  private contextLost = false;
  private reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  private stopContext: () => void = () => {};
  private currentDpr = 0;
  private audit = typeof location !== 'undefined' && new URLSearchParams(location.search).has('qa');
  private auditFrames: number[] = [];
  private auditRuns: object[] = [];

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new WebGLRenderer({canvas, antialias: false, alpha: false, powerPreference: 'high-performance', stencil: false, depth: true});
    this.renderer.autoClear = false;
    this.stopContext = watchContext(canvas, event => {
      this.contextLost = event === 'lost';
      if(event === 'restored' && !this.disposed) {
        this.resize();
        this.frame(0,false);
        this.last=performance.now();
      }
    });
    if (this.audit) this.renderer.info.autoReset = false;
    const rt = (samples = 0, depth = false) =>
      new WebGLRenderTarget(4, 4, {type: HalfFloatType, format: RGBAFormat, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: depth, samples, generateMipmaps: false});
    this.bgRT = rt();
    this.backRT = rt(0, true);
    this.mainRT = rt(4, true);
    this.peelRT = new WebGLRenderTarget(4, 4, {depthBuffer: true, depthTexture: new DepthTexture(4, 4, UnsignedIntType), minFilter: NearestFilter, magFilter: NearestFilter, generateMipmaps: false});
    for (let i = 0; i < 6; i++) this.mips.push(rt());

    this.quad = new Mesh(this.tri, this.sky);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);

    this.backdrop.uniforms.uTex.value = this.bgRT.texture;
    const back = new Mesh(this.tri, this.backdrop);
    back.frustumCulled = false;
    back.renderOrder = -10;
    this.main.add(back);
    this.main.add(this.summits.group);
    this.main.add(this.aerie.group);

    this.eagle = new Eagle();
    const U = this.eagle.u;
    U.uBg.value = this.bgRT.texture;
    U.uBack.value = this.backRT.texture;
    U.uDepth.value = this.peelRT.depthTexture;
    U.uNear.value = this.camera.near;
    U.uFar.value = this.camera.far;
    this.birdScene.add(this.eagle.group);
    this.fx.add(this.particles.points);

    store.actions.start = () => this.start();
    store.actions.call = () => (this.callAt = this.time);
    store.actions.pause = (b) => (this.paused = b);
  }

  /** Compile every program before the first frame (parallel compile where the driver allows it). */
  async init() {
    this.resize();
    this.frame(0, true);
    const r = this.renderer;
    // make everything visible for compilation
    this.aerie.group.visible = this.summits.group.visible = this.eagle.group.visible = true;
    const passes: Promise<unknown>[] = [r.compileAsync(this.main, this.camera), r.compileAsync(this.fx, this.camera)];
    for (const p of ['depth', 'back', 'front'] as const) {
      this.eagle.setPass(p);
      passes.push(r.compileAsync(this.birdScene, this.camera));
    }
    for (const m of [this.sky, this.down, this.up, this.comp] as ShaderMaterial[]) {
      this.quad.material = m;
      passes.push(r.compileAsync(this.quadScene, this.ortho));
    }
    this.quad.material = this.sky;
    let done = 0;
    const t0 = performance.now();
    await Promise.all(passes.map((p) => p.then(() => store.set({loadP: ++done / passes.length}))));
    if (this.disposed) return;
    performance.measure('eagle:compile', {start: t0, end: performance.now()});
    const t1 = performance.now();
    // Allocate actual render targets and upload later chapter geometry under the loader.
    for (const t of [11.5,15.5,20,0]) {
      await new Promise<void>(resolve => requestAnimationFrame(()=>resolve()));
      if(this.disposed) return;
      this.targetT=t;
      this.frame(0,true);
      this.render();
    }
    this.lastT=0;
    performance.measure('eagle:first-frame', {start: t1, end: performance.now()});
  }

  run() {
    const loop = () => {
      if (this.disposed) return;
      this.raf = requestAnimationFrame(loop);
      const now = performance.now();
      const elapsed = now - this.last;
      const dt = Math.min(0.05, (now - this.last) / 1000);
      this.last = now;
      if (!document.hidden && !this.contextLost) {
        if (this.audit) this.renderer.info.reset();
        this.frame(this.paused || this.reducedMotion ? 0 : dt, false);
        if (this.audit && this.auditRuns.length < 3) {
          this.auditFrames.push(elapsed);
          if (this.auditFrames.length === 180) {
            const sorted = [...this.auditFrames].sort((a,b) => a-b);
            this.auditRuns.push({medianMs:sorted[90],p95Ms:sorted[171],over50:sorted.filter(n=>n>50).length,drawCalls:this.renderer.info.render.calls,triangles:this.renderer.info.render.triangles,programs:this.renderer.info.programs?.length,memory:{...this.renderer.info.memory},buffer:[this.res.x,this.res.y]});
            this.canvas.dataset.measurements = JSON.stringify(this.auditRuns);
            this.auditFrames = [];
          }
        }
      }
    };
    loop();
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.introAt = this.time;
    store.set({started: true});
  }
  setScroll(_p: number, tFromP: number) {
    this.targetT = tFromP;
  }
  setPointer(x: number, y: number) {
    this.pointer.set(x, y);
  }

  resize() {
    const w = this.canvas.clientWidth || innerWidth;
    const h = this.canvas.clientHeight || innerHeight;
    const {dpr,coarse}=sceneResolution(w,h);
    if(w===this.size.x && (h===this.size.y || coarse) && dpr===this.currentDpr) return;
    this.currentDpr=dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.size.set(w, h);
    this.res.set(Math.round(w * dpr), Math.round(h * dpr));
    for (const t of [this.bgRT, this.backRT, this.mainRT, this.peelRT]) t.setSize(this.res.x, this.res.y);
    let mw = this.res.x, mh = this.res.y;
    for (const m of this.mips) {
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
      m.setSize(mw, mh);
    }
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.stopContext();
    const geometries=new Set<BufferGeometry>();
    const materials=new Set<Material>([this.sky,this.backdrop,this.down,this.up,this.comp]);
    const collect=()=>{
      for(const scene of [this.main,this.birdScene,this.fx,this.quadScene]) scene.traverse(node=>{
        const mesh=node as Mesh;
        if(mesh.geometry) geometries.add(mesh.geometry);
        if(mesh.material) for(const material of Array.isArray(mesh.material)?mesh.material:[mesh.material]) materials.add(material);
      });
    };
    for(const pass of ['depth','back','front'] as const){this.eagle.setPass(pass);collect();}
    for(const scene of [this.main,this.birdScene,this.fx]) scene.traverse(node=>{if(node instanceof InstancedMesh) node.dispose();});
    geometries.forEach(geometry=>geometry.dispose());
    materials.forEach(material=>material.dispose());
    for(const target of [this.bgRT,this.backRT,this.mainRT,this.peelRT,...this.mips]) target.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }

  // ───────────────────────────── per frame ─────────────────────────────
  private _camPos = new Vector3();
  private _camQ = new Quaternion();
  private _e = new Euler(0, 0, 0, 'YXZ');
  private _birdPos = new Vector3();
  private _v = new Vector3();
  private _v2 = new Vector3();
  private _m = new Matrix4();
  private pupil: [number, number] = [0.5, 0.5];

  private frame(dt: number, warm: boolean) {
    this.time += dt;
    const time = this.time;
    this.pointerS.x = damp(this.pointerS.x, this.pointer.x, 3, dt);
    this.pointerS.y = damp(this.pointerS.y, this.pointer.y, 3, dt);
    // Lenis supplies the single, time-based scroll filter; avoid a second lagging camera filter.
    this.t = this.targetT;
    const sp = dt > 0 ? Math.abs(this.t - this.lastT) / dt : 0;
    this.lastT = this.t;
    this.speed = damp(this.speed, sp, 4, dt);
    const t = this.t;
    const s = sample(t);
    const e = s.env;
    const aspect = this.size.x / this.size.y;
    const portrait = clamp((1.05 - aspect) / 0.55);
    const fit = 1 + portrait * 1.15;

    const ik = this.started ? (this.reducedMotion ? 1 : clamp((time - this.introAt) / INTRO_S)) : 0;
    const intro = easeInOutCubic(ik);
    const cs = (time - this.callAt) / CALL_S;
    const burst = cs >= 0 && cs <= 1 ? Math.pow(Math.sin(Math.PI * cs), 2) : 0;
    const roll = cs >= 0 && cs <= 1 ? easeInOutCubic(clamp((cs - 0.12) / 0.7)) * TAU : 0;

    // ── camera from the timeline (+ orbit override) ──
    const cam = this.camera;
    cam.fov = lerp(s.cam.fov, 56, portrait);
    this._camPos.set(0, s.cam.y, s.cam.z);
    const px = this.pointerS.x * 0.035, py = this.pointerS.y * 0.022;
    this._e.set(s.cam.pitch + py, Math.PI - s.cam.yaw - px, s.cam.roll, 'YXZ');
    this._camQ.setFromEuler(this._e);
    const orbit = orbitCamera(t, this._camPos, this._camQ);
    if (orbit) {
      this._camPos.copy(orbit.pos);
      this._camQ.copy(orbit.quat).multiply(new Quaternion().setFromEuler(new Euler(py, -px, 0, 'YXZ')));
    }

    // ── eagle ──
    const b = s.bird;
    this._birdPos.set(-b.rel[0] * (1 - 0.35 * portrait), b.rel[1], b.rel[2] * fit).add(this._camPos);
    this.phase += dt * TAU * b.hz * (1 + 0.6 * burst) * (this.started ? 1 : 0.6);
    const flapK = this.started ? smooth(0.35, 1, ik) : 0;
    const lookHead = t < 9 ? 1 : 0;
    this.eagle.update(
      {
        phase: this.phase,
        flap: lerp(0.05, b.flap, flapK) + 0.25 * burst,
        glide: lerp(1, b.glide, flapK),
        disp: b.disp * flapK,
        tuck: b.tuck,
        tail: lerp(0.7, b.tail, flapK),
        hy: b.hy - this.pointerS.x * 0.18 * lookHead,
        hp: b.hp - this.pointerS.y * 0.12 * lookHead,
        time,
        burst,
      },
      this._birdPos,
      b.yaw,
      b.pitch * lerp(0.3, 1, flapK),
      b.bank + roll,
    );
    const eagleVisible = b.vis > 0.5;
    this.eagle.group.visible = eagleVisible;

    // hero macro camera rides above the left wing, looking out along it
    if (ik < 1) {
      const W = this.eagle.world;
      const drift = Math.sin(time * 0.35) * 0.012;
      const heroEye = this._v.set(0.46 + this.pointerS.x * 0.05 + drift, 0.2 + this.pointerS.y * 0.03, 0.36).applyMatrix4(W);
      const heroTarget = this._v2.set(1.08, -0.06, -0.24).applyMatrix4(W);
      this._m.lookAt(heroEye, heroTarget, new Vector3(0, 1, 0).transformDirection(W));
      const heroQ = new Quaternion().setFromRotationMatrix(this._m);
      cam.position.copy(heroEye).lerp(this._camPos, intro);
      cam.quaternion.copy(heroQ).slerp(this._camQ, intro);
      cam.fov = lerp(48, cam.fov, intro);
    } else {
      cam.position.copy(this._camPos);
      cam.quaternion.copy(this._camQ);
    }

    // finale: push into the eagle's eye
    const push = smooth(19.66, 19.95, t);
    if (push > 0 && eagleVisible) {
      const eye = this.eagle.eyeWorld(-1);
      const away = this._v.copy(cam.position).sub(eye).normalize();
      const dst = this._v2.copy(eye).addScaledVector(away, 0.2);
      const e2 = push * push * (3 - 2 * push);
      cam.position.lerp(dst, e2);
      this._m.lookAt(cam.position, eye, new Vector3(0, 1, 0));
      cam.quaternion.slerp(new Quaternion().setFromRotationMatrix(this._m), smooth(0, 0.6, push));
      cam.fov = lerp(cam.fov, 30, e2);
    }
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();

    // ── the aerie and the summits ──
    this.aerie.update({pos: NEST, build: e.build, egg: e.egg, crack: e.crack, burst: e.burst, fade: e.nest, time, spin: time * 0.05 + t * 0.35, bg: this.bgRT.texture, res: this.res});
    const sumOn = t > SUMMIT_T[0] - 0.05 && t < SUMMIT_T[1] + 0.05 && e.terrain > 0.5;
    this.summits.update({origin: NEST, fade: e.terrain, time, dt, cam, pointer: this.pointerS, res: this.res, interactive: sumOn});
    const hov = sumOn ? this.summits.hovered : -1;
    if (store.get().hoverCase !== hov) store.set({hoverCase: hov});

    this.applyEnv(s, time, burst);
    if (!warm) this.render();

    store.emit({t, time, tone: e.text, speed: this.speed, pupil: this.pupil, summits: this.summits.screen});
    const st = store.get();
    const dark = e.text > 0.5;
    const callVisible = this.started && ik >= 1 && (t < 7.9 || (t > 19.1 && t < 19.7));
    if ((st.acts === 'dark') !== dark || st.footer !== e.iris > 0.6 || st.callVisible !== callVisible) store.set({acts: dark ? 'dark' : 'light', footer: e.iris > 0.6, callVisible});
  }

  private applyEnv(s: Shot, time: number, burst: number) {
    const e = s.env;
    const c = s.col;
    const U = this.sky.uniforms;
    const cam = this.camera;
    U.uInvProj.value.copy(cam.projectionMatrixInverse);
    U.uCamWorld.value.copy(cam.matrixWorld);
    U.uCamPos.value.copy(cam.position);
    U.uRes.value.copy(this.res);
    U.uTime.value = time;
    U.uTop.value.set(...c.skyTop);
    U.uMid.value.set(...c.skyMid);
    U.uHor.value.set(...c.skyHor);
    const sunDir = new Vector3(-Math.sin(e.sunAz) * Math.cos(e.sunEl), Math.sin(e.sunEl), Math.cos(e.sunAz) * Math.cos(e.sunEl));
    U.uSunDir.value.copy(sunDir);
    U.uSunCol.value.set(...c.sun);
    U.uSunSize.value = e.sunSize;
    U.uSunI.value = e.sunI;
    U.uHalo.value = e.halo;
    U.uEmblem.value = e.emblem;
    U.uClouds.value = e.clouds;
    U.uCloudLit.value.set(...c.cloudLit);
    U.uCloudShade.value.set(...c.cloudShade);
    U.uStars.value = e.stars;
    U.uBeam.value = e.beam;
    U.uBeamCol.value.set(...c.beam);
    // the beam falls on the egg wherever it is on screen
    if (e.beam > 0.001) {
      const pe = this.aerie.eggWorld(this._v).project(cam);
      U.uBeamY.value = pe.y * 0.5 + 0.5;
      U.uBeamX.value = pe.x * 0.5 + 0.5;
    }
    U.uAurora.value = e.aurora;
    U.uMountains.value = e.mountains;
    U.uLake.value = 0;

    const G = this.eagle.u;
    G.uRes.value.copy(this.res);
    G.uTime.value = time;
    G.uSunDir.value.copy(sunDir);
    G.uSunCol.value.set(...c.sun).multiplyScalar(e.sunI);
    G.uSkyTop.value.set(...c.skyTop);
    G.uSkyHor.value.set(...c.skyHor);
    G.uIrid.value = e.irid;
    G.uTrans.value = e.trans;
    G.uRefract.value = e.refract;
    G.uDark.value = e.dark;
    G.uWind.value = 1 + Math.min(this.speed * 0.6, 2.5);
    G.uPig.value.set(...c.pig);
    G.uPigW.value.set(...c.pigW);
    G.uDeep.value.set(...c.deep);
    G.uFilmA.value.set(...c.filmA);
    G.uFilmB.value.set(...c.filmB);
    G.uFilmC.value.set(...c.filmC);
    G.uEmis.value.set(...c.emis);
    G.uEmisAmt.value = e.emis;
    G.uGlow.value = burst * 0.35;

    this.summits.terrainU.uFog.value.set(...c.skyHor).multiplyScalar(0.8);

    // particles by act: champagne dust (day) → embers rising round the aerie (night) → aurora snow
    const P = this.particles.mat.uniforms;
    const t = s.t;
    P.uCam.value.copy(cam.position);
    P.uTime.value = time;
    P.uPix.value = this.res.y * 0.5;
    if (t < 8.2) {
      P.uBox.value.set(9, 6, 12);
      P.uColor.value.set(1.0, 0.95, 0.82);
      P.uAlpha.value = 0.4 * (1 - smooth(7.8, 8.15, t));
      P.uFall.value = 0.015;
      P.uSize.value = 0.022;
    } else if (t < 18.7) {
      P.uBox.value.set(3.2, 4, 7);
      P.uColor.value.set(1.0, 0.74, 0.38);
      P.uAlpha.value = 0.7 * smooth(10.0, 10.7, t) * (1 - smooth(18.45, 18.68, t)) * (1 - 0.55 * smooth(13.4, 13.9, t) * (1 - smooth(17.8, 18.1, t)));
      P.uFall.value = -0.06;
      P.uSize.value = 0.016;
    } else {
      P.uBox.value.set(10, 6, 12);
      P.uColor.value.set(0.75, 1.0, 0.92);
      P.uAlpha.value = 0.5 * smooth(18.85, 19.2, t) * (1 - smooth(19.75, 19.9, t));
      P.uFall.value = 0.08;
      P.uSize.value = 0.02;
    }

    const C = this.comp.uniforms;
    C.uRes.value.copy(this.res);
    C.uTime.value = time;
    C.uBloomI.value = e.bloom;
    C.uExposure.value = e.exposure;
    C.uGrain.value = e.grain;
    C.uLake.value = 0;
    C.uFlash.value = e.burst * 0.22;
    const iris = e.iris;
    C.uIris.value = iris;
    if (iris > 0) {
      const eye = this.eagle.eyeWorld(-1);
      const pe = this._v2.copy(eye).project(cam);
      const edge = eye.clone().addScaledVector(new Vector3(0, 1, 0).applyQuaternion(cam.quaternion), 0.0101).project(cam);
      const rEye = Math.abs(edge.y - pe.y) * 0.5;
      const g = smooth(0.05, 1, iris);
      const cx = lerp(pe.x * 0.5 + 0.5, 0.5, g);
      const cy = lerp(pe.y * 0.5 + 0.5, 0.56, g);
      C.uIrisC.value.set(cx, cy);
      C.uIrisR.value = lerp(rEye, 0.62, g);
      C.uPupil.value = 0.3 + 0.04 * Math.sin(time * 0.6) - 0.05 * Math.min(1, Math.hypot(this.pointerS.x, this.pointerS.y));
      this.pupil = [cx, cy];
    }
  }

  private pass(mat: ShaderMaterial, target: WebGLRenderTarget | null) {
    this.quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quadScene, this.ortho);
  }

  private render() {
    const r = this.renderer;
    const cam = this.camera;
    // 1. environment
    this.pass(this.sky, this.bgRT);
    if (this.eagle.group.visible) {
      // 2. nearest eagle surface (depth only)
      this.eagle.setPass('depth');
      r.setRenderTarget(this.peelRT);
      r.clear(true, true, false);
      r.render(this.birdScene, cam);
      // 3. the layer behind it, over the sky → what the front glass refracts
      this.backdrop.uniforms.uTex.value = this.bgRT.texture;
      r.setRenderTarget(this.backRT);
      r.clear(true, true, false);
      this.pass(this.backdrop, this.backRT);
      this.eagle.setPass('back');
      r.setRenderTarget(this.backRT);
      r.render(this.birdScene, cam);
      this.eagle.setPass('front');
    }
    // 4. main: backdrop + aerie/terrain, the eagle's front glass, then additive particles
    r.setRenderTarget(this.mainRT);
    r.clear(true, true, false);
    r.render(this.main, cam);
    if (this.eagle.group.visible) r.render(this.birdScene, cam);
    r.render(this.fx, cam);
    // 5. bloom pyramid
    let src = this.mainRT.texture;
    this.mips.forEach((m, i) => {
      this.down.uniforms.uTex.value = src;
      this.down.uniforms.uTexel.value.set(1 / (i === 0 ? this.res.x : this.mips[i - 1].width), 1 / (i === 0 ? this.res.y : this.mips[i - 1].height));
      this.down.uniforms.uFirst.value = i === 0 ? 1 : 0;
      this.pass(this.down, m);
      src = m.texture;
    });
    for (let i = this.mips.length - 1; i > 0; i--) {
      this.up.uniforms.uTex.value = this.mips[i].texture;
      this.up.uniforms.uTexel.value.set(1 / this.mips[i].width, 1 / this.mips[i].height);
      this.pass(this.up, this.mips[i - 1]);
    }
    // 6. composite to screen
    this.comp.uniforms.uScene.value = this.mainRT.texture;
    this.comp.uniforms.uBloom.value = this.mips[0].texture;
    this.pass(this.comp, null);
  }
}
