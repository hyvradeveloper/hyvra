"use client";

// 📖 Docs: obsidian/frontend/animation-system.md → "Gutter reveals"

import { useEffect, useRef, useState, type RefObject } from "react";

import { useStill } from "@/hooks/use-motion-off";

/**
 * A block plays its entrance once, when 15% of it is on screen (Animations
 * 9629:7805 → Общие правила). Motion off (reduced motion, robot form): shown
 * from the first render.
 */
export const useReveal = <T extends HTMLElement = HTMLElement>(
  threshold = 0.15,
): [RefObject<T | null>, boolean] => {
  const ref = useRef<T>(null);
  const motionOff = useStill();
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (motionOff) return;
    const node = ref.current;
    if (!node) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setShown(true);
          io.disconnect();
        }
      },
      { threshold },
    );
    io.observe(node);
    return () => io.disconnect();
  }, [motionOff, threshold]);

  return [ref, shown || motionOff];
};

/** Ease-out from the Animations frame, cubic-bezier(0.22, 1, 0.36, 1). */
export const easeOut = (t: number): number => {
  // Solve the bezier for x → y with a few Newton steps.
  const p1x = 0.22, p1y = 1, p2x = 0.36, p2y = 1;
  const cx = 3 * p1x, bx = 3 * (p2x - p1x) - cx, ax = 1 - cx - bx;
  const cy = 3 * p1y, by = 3 * (p2y - p1y) - cy, ay = 1 - cy - by;
  let u = t;
  for (let i = 0; i < 6; i++) {
    const x = ((ax * u + bx) * u + cx) * u - t;
    const d = (3 * ax * u + 2 * bx) * u + cx;
    if (Math.abs(d) < 1e-6) break;
    u -= x / d;
  }
  u = Math.min(1, Math.max(0, u));
  return ((ay * u + by) * u + cy) * u;
};

/** A react-spring config for a timed tween on the frame's ease-out. */
export const tween = (duration: number) => ({ duration, easing: easeOut });
