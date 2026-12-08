// Camera moves that are geometric rather than keyframed: the eagle-like circling over the summits around the aerie,
// and the descent back to the egg for the spark.
import {Matrix4, Quaternion, Vector3} from 'three';
import {smooth} from './math';

/** World position of the aerie (nest origin) — 3 units ahead of the parked night camera, a little below. */
export const NEST = new Vector3(0, -0.42, 66.6);
export const ORBIT_R = 5.6;
export const ORBIT_H = 2.5;
export const ORBIT_T = {rise: [13.35, 14.05], circle: [14.05, 17.85], land: [17.85, 18.35]} as const;
/** Camera pose at the end of the descent (the timeline takes over from exactly here). */
export const LAND_POS = new Vector3(0, 0.2, 64.2);

const _m = new Matrix4();
const UP = new Vector3(0, 1, 0);
const lookQ = (pos: Vector3, target: Vector3) => new Quaternion().setFromRotationMatrix(_m.lookAt(pos, target, UP));
export const orbitPos = (phi: number) => new Vector3(Math.cos(phi) * ORBIT_R, ORBIT_H, Math.sin(phi) * ORBIT_R).add(NEST);
export const orbitTarget = () => NEST.clone().add(new Vector3(0, 0.3, 0));
const START = -Math.PI / 2;

/** Orbit angle for t inside the circling window. */
export function orbitPhi(t: number) {
  const [a, b] = ORBIT_T.circle;
  const u = Math.min(1, Math.max(0, (t - a) / (b - a)));
  const e = u * u * (3 - 2 * u);
  return START + Math.PI * 2 * (u * 0.6 + e * 0.4);
}

/** Overrides the timeline camera between 13.35 and 18.35. Returns null outside. */
export function orbitCamera(t: number, basePos: Vector3, baseQ: Quaternion): {pos: Vector3; quat: Quaternion} | null {
  const [r0, r1] = ORBIT_T.rise;
  const [, c1] = ORBIT_T.circle;
  const [l0, l1] = ORBIT_T.land;
  if (t < r0 || t > l1) return null;
  const T = orbitTarget();
  if (t < r1) {
    const e = smooth(r0, r1, t);
    const p = orbitPos(START);
    return {pos: basePos.clone().lerp(p, e), quat: baseQ.clone().slerp(lookQ(p, T), e)};
  }
  if (t < c1) {
    const p = orbitPos(orbitPhi(t));
    return {pos: p, quat: lookQ(p, T)};
  }
  const e = smooth(l0, l1, t);
  const p = orbitPos(START).lerp(LAND_POS, e);
  const target = T.clone().lerp(NEST.clone(), e);
  return {pos: p, quat: lookQ(p, target)};
}
