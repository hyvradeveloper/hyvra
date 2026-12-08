"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "05 Latest"

import { animated, useSpring } from "@react-spring/web";

import { tween, useReveal } from "@/hooks/use-reveal";

/** The «Scroll to spin» mark (icon-spin.svg, 14 × 14): one turn as the block comes in, 0.8 s. */
export const SpinIcon = () => {
  const [ref, shown] = useReveal<HTMLSpanElement>();
  const { r } = useSpring({ r: shown ? 360 : 0, config: tween(800) });
  return (
    <animated.span
      ref={ref}
      aria-hidden
      className="inline-block size-[0.875rem] bg-[url(/assets/ui/icon-spin.svg)] bg-contain"
      style={{ transform: r.to((v) => `rotate(${v}deg)`) }}
    />
  );
};
