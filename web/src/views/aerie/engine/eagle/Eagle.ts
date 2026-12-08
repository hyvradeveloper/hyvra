// The procedural crystal eagle: ~1.2k instanced feathers on a flight rig, a glass body core, an SDF-sculpted head
// with a gold hooked beak, gold eyes and tucked feet. Three material sets drive the two-layer glass (see crystal.ts).
import {DynamicDrawUsage, Euler, Group, InstancedBufferAttribute, InstancedMesh, Matrix4, Mesh, Quaternion, SphereGeometry, Vector3, type Material} from 'three';
import {featherMaterial, glassUniforms, solidMaterial, type GlassUniforms, type Pass} from '../shaders/crystal';
import {bodyGeometry, featherGrid, feetGeometry} from './geometry';
import {buildHead, HEAD_EYE} from './head';
import {buildSpecs, placeFeathers, staticAttributes, type Spec} from './layout';
import {NECK_PIVOT, solveRig, type PoseIn, type RigOut} from './rig';

type Slot = {mesh: Mesh; mats: Record<Pass, Material>};

export class Eagle {
  group = new Group();
  u: GlassUniforms = glassUniforms();
  specs: Spec[];
  feathers: InstancedMesh;
  private slots: Slot[] = [];
  private bend: InstancedBufferAttribute;
  private headM = new Matrix4();
  private headGroup = new Group();
  private body: Mesh;
  private feet: Mesh;
  rig!: RigOut;
  /** Body-space → world. */
  world = new Matrix4();

  constructor() {
    const head = buildHead();
    this.specs = buildSpecs(head.samples);
    const grid = featherGrid();
    const {shape, params, misc} = staticAttributes(this.specs);
    grid.setAttribute('aShape', new InstancedBufferAttribute(shape, 4));
    grid.setAttribute('aParams', new InstancedBufferAttribute(params, 4));
    grid.setAttribute('aMisc', new InstancedBufferAttribute(misc, 4));
    this.bend = new InstancedBufferAttribute(new Float32Array(this.specs.length * 2), 2);
    this.bend.setUsage(DynamicDrawUsage);
    grid.setAttribute('aBend', this.bend);
    const u = this.u;
    const set = (f: (p: Pass) => Material) => ({depth: f('depth'), back: f('back'), front: f('front')});

    this.feathers = new InstancedMesh(grid, featherMaterial(u), this.specs.length);
    this.feathers.instanceMatrix.setUsage(DynamicDrawUsage);
    this.slots.push({mesh: this.feathers, mats: set((p) => featherMaterial(u, p))});

    this.body = new Mesh(bodyGeometry());
    this.slots.push({mesh: this.body, mats: set((p) => solidMaterial(u, 'core', p, 0))});
    const headMesh = new Mesh(head.geometry);
    this.slots.push({mesh: headMesh, mats: set((p) => solidMaterial(u, 'head', p, 1))});
    const eyeGeo = new SphereGeometry(HEAD_EYE.r, 32, 20);
    for (const side of [1, -1]) {
      const dir = HEAD_EYE.dir.clone().setX(HEAD_EYE.dir.x * side);
      const eye = new Mesh(eyeGeo);
      eye.position.copy(HEAD_EYE.c).setX(HEAD_EYE.c.x * side);
      this.slots.push({mesh: eye, mats: set((p) => solidMaterial(u, 'eye', p, 0, dir))});
      this.headGroup.add(eye);
    }
    this.headGroup.add(headMesh);
    this.feet = new Mesh(feetGeometry());
    this.slots.push({mesh: this.feet, mats: set((p) => solidMaterial(u, 'gold', p))});

    for (const o of [this.feathers, this.body, this.feet, this.headGroup]) {
      o.matrixAutoUpdate = false;
      o.frustumCulled = false;
      this.group.add(o);
    }
    for (const s of this.slots) s.mesh.frustumCulled = false;
    this.setPass('front');
  }

  setPass(p: Pass) {
    for (const s of this.slots) s.mesh.material = s.mats[p];
  }

  private _q = new Quaternion();
  private _e = new Euler(0, 0, 0, 'YXZ');
  private _s = new Vector3();
  private _hq = new Quaternion();
  private _tmp = new Matrix4();

  /** pos: world position; yaw (+ toward screen right), pitch (+ nose up), bank (+ right wing down). */
  update(pose: PoseIn, pos: Vector3, yaw: number, pitch: number, bank: number, scale = 1) {
    const rig = solveRig(pose);
    this.rig = rig;
    this._e.set(-(pitch + rig.bodyPitch), -yaw, bank, 'YXZ');
    this._q.setFromEuler(this._e);
    this._s.setScalar(scale);
    const p = pos.clone();
    p.y += rig.bob * scale;
    this.world.compose(p, this._q, this._s);

    this._e.set(rig.hp, rig.hy, 0, 'YXZ');
    this._hq.setFromEuler(this._e);
    this.headM.makeTranslation(NECK_PIVOT.x, NECK_PIVOT.y, NECK_PIVOT.z);
    this._tmp.makeRotationFromQuaternion(this._hq);
    this.headM.multiply(this._tmp);
    this._tmp.makeTranslation(-NECK_PIVOT.x, -NECK_PIVOT.y, -NECK_PIVOT.z);
    this.headM.multiply(this._tmp);

    placeFeathers(this.specs, rig, this.headM, this.feathers.instanceMatrix.array as Float32Array, this.bend.array as Float32Array);
    this.feathers.instanceMatrix.needsUpdate = true;
    this.bend.needsUpdate = true;

    for (const o of [this.feathers, this.body, this.feet]) {
      o.matrix.copy(this.world);
      o.matrixWorldNeedsUpdate = true;
    }
    this.headGroup.matrix.copy(this.world).multiply(this.headM);
    this.headGroup.matrixWorldNeedsUpdate = true;
  }

  /** World-space eye centre (side 1 = left, -1 = right). */
  eyeWorld(side: 1 | -1 = 1, out = new Vector3()) {
    return out.copy(HEAD_EYE.c).setX(HEAD_EYE.c.x * side).applyMatrix4(this.headM).applyMatrix4(this.world);
  }
}
