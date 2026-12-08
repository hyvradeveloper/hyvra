"use client";

// 📖 Docs: obsidian/frontend/animation-system.md → "Gutter reveals"

import { animated, to, useSpring } from "@react-spring/web";
import { createContext, useContext, type CSSProperties, type ReactNode } from "react";

import { tween, useReveal } from "@/hooks/use-reveal";

const Shown = createContext(true);

type Tag = "div" | "section" | "ul" | "ol" | "li" | "p" | "span" | "nav" | "footer" | "header" | "article";

/**
 * A block (or part of one) that plays its entrance once, when 15% of it is on
 * screen. Its `RevealItem`s animate from the shared moment, each with its own
 * delay. Motion off: everything rests at its end state.
 */
export const RevealGroup = ({
  as = "div",
  className,
  style,
  children,
  id,
  threshold,
  ...aria
}: {
  as?: Tag;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  id?: string;
  threshold?: number;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) => {
  const [ref, shown] = useReveal<HTMLElement>(threshold);
  const Tag = as as "div";
  return (
    <Shown.Provider value={shown}>
      <Tag ref={ref as React.Ref<HTMLDivElement>} id={id} className={className} style={style} {...aria}>
        {children}
      </Tag>
    </Shown.Provider>
  );
};

/** True once the nearest RevealGroup has entered (true outside any group). */
export const useShown = () => useContext(Shown);

/**
 * Fade + rise (y → 0) after `delay` ms once the group is shown. Transform and
 * opacity only (Animations → Общие правила).
 */
export const RevealItem = ({
  as = "div",
  delay = 0,
  y = 16,
  duration = 600,
  scale,
  show,
  className,
  style,
  children,
}: {
  as?: Tag;
  delay?: number;
  y?: number;
  duration?: number;
  scale?: number;
  /** Override the group (e.g. the first screen waits for the preloader). */
  show?: boolean;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}) => {
  const groupShown = useShown();
  const on = show ?? groupShown;
  const spring = useSpring({
    from: { opacity: 0, y, s: scale ?? 1 },
    to: on ? { opacity: 1, y: 0, s: 1 } : { opacity: 0, y, s: scale ?? 1 },
    delay: on ? delay : 0,
    immediate: !on,
    config: tween(duration),
  });
  const A = animated[as];
  return (
    <A
      className={className}
      style={{
        ...style,
        opacity: spring.opacity,
        transform: to([spring.y, spring.s], (v, s) => `translate3d(0, ${v}px, 0)${scale !== undefined ? ` scale(${s})` : ""}`),
      }}
    >
      {children}
    </A>
  );
};

/** A 1 px rule drawn left → right (scaleX 0 → 1) when its group enters. */
export const RevealRule = ({ delay = 0, duration = 600, className = "" }: { delay?: number; duration?: number; className?: string }) => {
  const on = useShown();
  const { s } = useSpring({ s: on ? 1 : 0, delay: on ? delay : 0, immediate: !on, config: tween(duration) });
  return (
    <animated.span
      aria-hidden
      className={`block h-px origin-left bg-foreground ${className}`}
      style={{ transform: s.to((v) => `scaleX(${v})`) }}
    />
  );
};

/** A box revealed from the bottom up (clip-path inset 100% → 0) when its group enters. */
export const RevealClip = ({
  delay = 0,
  duration = 900,
  className = "",
  children,
}: {
  delay?: number;
  duration?: number;
  className?: string;
  children: ReactNode;
}) => {
  const on = useShown();
  const { c } = useSpring({ c: on ? 0 : 100, delay: on ? delay : 0, immediate: !on, config: tween(duration) });
  return (
    <animated.div className={className} style={{ clipPath: c.to((v) => `inset(${v}% 0 0 0)`) }}>
      {children}
    </animated.div>
  );
};
