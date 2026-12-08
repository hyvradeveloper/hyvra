"use client";

// 📖 Docs: obsidian/frontend/design-system.md → "Gutter ranges"

import { useSyncExternalStore } from "react";

import { bpOf, type Bp, type PerBp } from "@/lib/breakpoints";

const subscribe = (cb: () => void) => {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
};

/**
 * The current layout range (base 390 · md 768 · lg 1024 · xl 1440), for the
 * few values CSS can't hold (SVG geometry, canvas sizes). The server and the
 * first client render answer `xl`; the real range follows on hydration.
 */
export const useBp = (): Bp =>
  useSyncExternalStore(
    subscribe,
    () => bpOf(document.documentElement.clientWidth),
    () => "xl",
  );

/** Pick the value for the current range. */
export const usePerBp = <T,>(values: PerBp<T>): T => values[useBp()];
