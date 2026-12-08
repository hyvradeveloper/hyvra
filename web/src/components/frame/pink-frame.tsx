"use client";

// 📖 Docs: obsidian/frontend/components/common.md → "Pink frame"

import { animated, useSpring } from "@react-spring/web";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { tween } from "@/hooks/use-reveal";
import { rootScale } from "@/lib/breakpoints";

interface Box {
  w: number;
  h: number;
  tl: [number, number];
  br: [number, number];
}

/**
 * The window outline: outer rectangle minus a window whose top-right and
 * bottom-left corners are rounded `r`, with two tabs (top-left, bottom-right)
 * left in pink. A tab's free corner is rounded `r`, its joins with the stroke
 * are square (Figma frame-pink-1024/768/390.svg).
 */
const framePath = ({ w, h, tl, br }: Box, s: number, r: number, tr: number): string => {
  const [tw, th] = tl;
  const [bw, bh] = br;
  const outer = `M0 0H${w}V${h}H0Z`;
  const win = [
    `M${tw} ${s}`,
    `H${w - s - r}`,
    `A${r} ${r} 0 0 1 ${w - s} ${s + r}`,
    // No bottom tab (bw 0): the window's corner there is square.
    ...(bw > 0 ? [`V${h - bh}`, `H${w - bw + tr}`, `A${tr} ${tr} 0 0 0 ${w - bw} ${h - bh + tr}`, `V${h - s}`] : [`V${h - s}`]),
    `H${s + r}`,
    `A${r} ${r} 0 0 1 ${s} ${h - s - r}`,
    `V${th}`,
    `H${tw - tr}`,
    `A${tr} ${tr} 0 0 0 ${tw} ${th - tr}`,
    "Z",
  ].join("");
  return outer + win;
};

/**
 * Pink frame with its two tabs (hero photo, open menu). Size comes from the
 * box it fills; the tabs are the labels plus `pad` on every side.
 *
 * `play`: the frame draws itself clockwise from the top-left tab (a mask
 * stroke along the outer edge, `duration` ms), then the tab labels fade in
 * (0.3 s). `instant` shows it at rest (reduced motion, robot form).
 */
export const PinkFrame = ({
  stroke,
  radius,
  tabRadius,
  pad,
  topLeft,
  bottomRight,
  play,
  delay = 0,
  duration = 800,
  instant = false,
  className = "",
}: {
  /** Design px; scaled with the page (the root font-size). */
  stroke: number;
  /** The window's top-right / bottom-left corners. */
  radius: number;
  /** The tabs' free corner (default = `radius`; 1440 in Figma: 0, square). */
  tabRadius?: number;
  pad: number;
  topLeft: ReactNode;
  bottomRight: ReactNode;
  play: boolean;
  delay?: number;
  duration?: number;
  instant?: boolean;
  className?: string;
}) => {
  const root = useRef<HTMLDivElement>(null);
  const tlRef = useRef<HTMLDivElement>(null);
  const brRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [bottomTab, setBottomTab] = useState(true);
  const [k, setK] = useState(1);
  const maskId = `pf-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`;

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const scale = rootScale();
      setK(scale);
      const p = pad * scale;
      const tl = tlRef.current;
      const br = brRef.current;
      if (!tl || !br) return;
      const tlBox: [number, number] = [tl.offsetWidth + 2 * p, tl.offsetHeight + 2 * p];
      const brBox: [number, number] = [br.offsetWidth + 2 * p, br.offsetHeight + 2 * p];
      // A frame too short for both tabs (small phones) keeps the top one only.
      const roomy = el.clientHeight >= tlBox[1] + brBox[1] + 2 * radius * scale;
      setBottomTab(roomy);
      setBox({ w: el.clientWidth, h: el.clientHeight, tl: tlBox, br: roomy ? brBox : [0, 0] });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (tlRef.current) ro.observe(tlRef.current);
    if (brRef.current) ro.observe(brRef.current);
    return () => ro.disconnect();
  }, [pad, radius]);

  const { draw } = useSpring({
    draw: play || instant ? 1 : 0,
    delay: play && !instant ? delay : 0,
    immediate: instant || !play,
    config: tween(duration),
  });
  const { labels } = useSpring({
    labels: play || instant ? 1 : 0,
    delay: play && !instant ? delay + duration : 0,
    immediate: instant || !play,
    config: tween(300),
  });

  const perimeter = box ? 2 * (box.w + box.h) : 0;
  const band = box ? 2 * Math.max(box.tl[0], box.tl[1], box.br[0], box.br[1], stroke * k) + 4 : 0;

  return (
    <div ref={root} className={`pointer-events-none absolute ${className}`}>
      {box && (
        <svg aria-hidden className="absolute inset-0 overflow-visible" width={box.w} height={box.h}>
          <defs>
            <mask id={maskId} maskUnits="userSpaceOnUse" x={-band} y={-band} width={box.w + 2 * band} height={box.h + 2 * band}>
              <animated.path
                d={`M0 0H${box.w}V${box.h}H0Z`}
                fill="none"
                stroke="white"
                strokeWidth={band}
                strokeDasharray={`${perimeter} ${perimeter}`}
                strokeDashoffset={draw.to((v) => perimeter * (1 - v))}
              />
            </mask>
          </defs>
          <path d={framePath(box, stroke * k, radius * k, (tabRadius ?? radius) * k)} fill="var(--pink)" fillRule="evenodd" mask={`url(#${maskId})`} />
        </svg>
      )}
      <animated.div
        ref={tlRef}
        className="pointer-events-auto absolute font-mono text-label font-medium uppercase"
        style={{ left: `${pad / 16}rem`, top: `${pad / 16}rem`, opacity: labels }}
      >
        {topLeft}
      </animated.div>
      <animated.div
        ref={brRef}
        className="pointer-events-auto absolute text-right font-mono text-label font-medium uppercase"
        style={{ right: `${pad / 16}rem`, bottom: `${pad / 16}rem`, opacity: labels, visibility: bottomTab ? "visible" : "hidden" }}
      >
        {bottomRight}
      </animated.div>
    </div>
  );
};
