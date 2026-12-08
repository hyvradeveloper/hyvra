"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "02 Stories"

import { useEffect, useRef, type ReactNode } from "react";

import { useMotionOff } from "@/hooks/use-motion-off";
import { subscribeToTicker } from "@/lib/animation/ticker";
import { BP_MIN, FINE_POINTER } from "@/lib/breakpoints";

/**
 * Inside the feature photo: parallax at 0.9 of the scroll (the picture moves
 * 10% slower than the page). Mouse devices on the 1440 layout only (Касание / 1024 и
 * ниже: без параллакса). The child is scaled up so its edges never show.
 */
export const Parallax = ({ children, className = "" }: { children: ReactNode; className?: string }) => {
  const ref = useRef<HTMLDivElement>(null);
  const motionOff = useMotionOff();

  useEffect(() => {
    const el = ref.current;
    if (!el || motionOff) return;
    if (!window.matchMedia(FINE_POINTER).matches || window.innerWidth < BP_MIN.xl) return;
    let last = NaN;
    const off = subscribeToTicker(() => {
      const r = el.parentElement!.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) return;
      const y = Math.round((r.top + r.height / 2 - window.innerHeight / 2) * -0.1 * 10) / 10;
      if (y === last) return;
      last = y;
      el.style.transform = `translate3d(0, ${y}px, 0) scale(1.12)`;
    }, () => 0);
    return () => {
      off();
      el.style.transform = "";
    };
  }, [motionOff]);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
};
