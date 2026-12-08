// Tiny store: `state` changes rarely (React subscribes); `frame` is written every frame for direct-DOM listeners.
export type UIState = {
  loaded: boolean;
  loadP: number;
  started: boolean;
  soundOn: boolean;
  hoverCase: number;
  openCase: number;
  linkHover: boolean;
  acts: 'light' | 'dark';
  footer: boolean;
  callVisible: boolean;
};
export type SummitScreen = {x: number; y: number; v: number; front: number};
export type Frame = {t: number; time: number; tone: number; speed: number; pupil: [number, number]; summits: SummitScreen[]};

const listeners = new Set<() => void>();
const frameListeners = new Set<(f: Frame) => void>();
let state: UIState = {loaded: false, loadP: 0, started: false, soundOn: false, hoverCase: -1, openCase: -1, linkHover: false, acts: 'light', footer: false, callVisible: false};

export const store = {
  get: () => state,
  set(p: Partial<UIState>) {
    let changed = false;
    for (const k in p) if ((state as Record<string, unknown>)[k] !== (p as Record<string, unknown>)[k]) changed = true;
    if (!changed) return;
    state = {...state, ...p};
    listeners.forEach((l) => l());
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
  frame: {t: 0, time: 0, tone: 0, speed: 0, pupil: [0.5, 0.5], summits: []} as Frame,
  emit(f: Frame) {
    store.frame = f;
    frameListeners.forEach((l) => l(f));
  },
  onFrame(l: (f: Frame) => void) {
    frameListeners.add(l);
    return () => void frameListeners.delete(l);
  },
  // engine hooks the UI can call
  actions: {
    start: () => {},
    call: () => {},
    jumpTo: (_t: number) => {},
    pause: (_b: boolean) => {},
  },
};
