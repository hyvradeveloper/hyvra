"use client";

// 📖 Docs: obsidian/frontend/animation-system.md → "Gutter reveals"

import { animated, useSpring } from "@react-spring/web";
import type { ReactNode } from "react";

import { tween } from "@/hooks/use-reveal";

/**
 * One line rising out of its mask (y 100% → 0). The mask is 0.12em taller on
 * each side than the line box (negative margins keep the layout), so tight
 * Display leading never shaves the glyphs.
 */
export const MaskLine = ({
  children,
  show,
  delay = 0,
  duration = 800,
  instant = false,
}: {
  children: ReactNode;
  show: boolean;
  delay?: number;
  duration?: number;
  instant?: boolean;
}) => {
  const { y } = useSpring({
    y: show ? 0 : 110,
    delay: show && !instant ? delay : 0,
    immediate: instant || !show,
    config: tween(duration),
  });
  return (
    <span className="-my-[0.12em] block overflow-hidden py-[0.12em]">
      <animated.span className="block" style={{ transform: y.to((v) => `translate3d(0, ${v}%, 0)`) }}>
        {children}
      </animated.span>
    </span>
  );
};
