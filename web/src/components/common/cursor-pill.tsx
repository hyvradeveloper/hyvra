"use client";

// 📖 Docs: obsidian/frontend/components/common.md → "Cursor pill"

import { animated, to, useSpring } from "@react-spring/web";
import { useEffect, useState } from "react";

import { useMotionOff } from "@/hooks/use-motion-off";
import { FINE_POINTER } from "@/lib/breakpoints";

/**
 * The «Read →» / «Open →» cursor (States: Ink pill, Paper Label, 12 / 4,
 * r 16) over anything with `data-cursor`. Mouse devices only; it follows the
 * pointer and fades in 0.3 s. The real cursor stays (the pill is a caption,
 * not a replacement), so nothing is lost if it lags.
 */
export const CursorPill = () => {
  const motionOff = useMotionOff();
  const [text, setText] = useState("");
  const [{ x, y, o }, api] = useSpring(() => ({ x: 0, y: 0, o: 0, config: { tension: 500, friction: 40 } }));

  useEffect(() => {
    if (!window.matchMedia(FINE_POINTER).matches) return;
    let current = "";
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const target = (e.target as Element | null)?.closest<HTMLElement>("[data-cursor]");
      const label = target?.dataset.cursor ?? "";
      if (label !== current) {
        current = label;
        if (label) setText(label);
        api.start({ o: label ? 1 : 0, config: { duration: 300 } });
      }
      api.start({ x: e.clientX + 16, y: e.clientY + 16, immediate: motionOff || !label });
    };
    const leave = () => {
      current = "";
      api.start({ o: 0 });
    };
    window.addEventListener("pointermove", move, { passive: true });
    document.documentElement.addEventListener("pointerleave", leave);
    return () => {
      window.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
    };
  }, [api, motionOff]);

  return (
    <animated.div
      aria-hidden
      className="pointer-events-none fixed left-0 top-0 z-[60] rounded-[1rem] bg-foreground px-3 py-1 font-mono text-label font-medium uppercase text-inverse"
      style={{ opacity: o, transform: to([x, y], (vx, vy) => `translate3d(${vx}px, ${vy}px, 0)`) }}
    >
      {text}
    </animated.div>
  );
};
