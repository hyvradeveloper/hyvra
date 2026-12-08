import { create } from "zustand";

/**
 * The first-load intro, shared by the preloader, the first screen, the header
 * and the ground (handoff → Прелоадер, Анимации «Первый экран»; obsidian/frontend/intro.md).
 *
 * - `loading` — the preloader counts; the first screen waits under it.
 * - `held`    — (flag) the first screen has painted at rest under the opaque
 *               preloader and is now switched to its start state, still
 *               covered. Until then it is served at rest, so the hero photo
 *               is the LCP at first paint, not at the reveal (optimization-history).
 * - `done`    — the preloader is leaving: the first screen, the header and the
 *               light play their entrance.
 * - `logoLanded` — the preloader's monogram has flown into the header logo's
 *               place; the header shows its own logo from then on.
 *
 * Starts at `loading`: the home view renders the preloader on the server, so
 * the first paint is already covered. The robot form and reduced motion count
 * as done (`useIntroDone()` in the first screen).
 */
export type IntroPhase = "loading" | "done";

interface UseIntro {
  phase: IntroPhase;
  logoLanded: boolean;
  held: boolean;
  setHeld: (held: boolean) => void;
  setPhase: (phase: IntroPhase) => void;
  setLogoLanded: (landed: boolean) => void;
}

export const useIntro = create<UseIntro>((set) => ({
  phase: "loading",
  logoLanded: false,
  held: false,
  setHeld: (held) => set({ held }),
  setPhase: (phase) => set({ phase }),
  setLogoLanded: (logoLanded) => set({ logoLanded }),
}));
