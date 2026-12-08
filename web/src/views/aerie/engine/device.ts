/** Bound render-target cost across high-DPI phones and very large monitors. */
export const SCENE_DEVICE = {
  compactWidth: 900,
  compactDpr: 1.5,
  desktopDpr: 1.5,
  pixelBudget: 2_400_000,
  introSeconds: 1.8,
} as const;
export function sceneResolution(width:number,height:number) {
  const coarse = matchMedia('(pointer: coarse)').matches;
  const cap = coarse || width < SCENE_DEVICE.compactWidth ? SCENE_DEVICE.compactDpr : SCENE_DEVICE.desktopDpr;
  return {coarse,dpr:Math.min(devicePixelRatio||1,cap,Math.sqrt(SCENE_DEVICE.pixelBudget/(width*height)))};
}
