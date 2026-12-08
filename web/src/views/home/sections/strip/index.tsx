"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "03 / 06 Strips"

import { useEffect, useRef } from "react";

import { useMotionOff } from "@/hooks/use-motion-off";
import { subscribeToTicker } from "@/lib/animation/ticker";
import { FINE_POINTER } from "@/lib/breakpoints";
import { createFrameClock, damp } from "@/lib/scene/per-frame";

const SPEED = 40; // px/s
const MAX_BOOST = 3;
const RECOVER_S = 0.6;

const StripUnit = ({ hidden, text, short }: { hidden: boolean; text: string; short?: string }) => (
  <span aria-hidden={hidden || undefined} className="shrink-0 whitespace-pre">
    <span className={short ? "hidden md:inline" : undefined}>{text}</span>
    {short && <span className="md:hidden">{short}</span>}
  </span>
);

/**
 * Strip (UI kit 9599:7865): a 64 px band (Pink 03 / Tomato 06), one Label
 * line running left forever at 40 px/s. The scroll speeds it up (to ×3) and
 * turns it with the scroll's direction; after the scroll stops it settles back
 * to 40 px/s in 0.6 s. Mouse hover stops it. The text starts 40 from the
 * left at every width and runs past the right edge; the band spans the screen
 * past 1920. Reduced motion: it stands. `short` is the 390 line.
 */
export const Strip = ({
  text,
  short,
  tone,
  label,
}: {
  text: string;
  short?: string;
  tone: "pink" | "tomato";
  label: string;
}) => {
  const track = useRef<HTMLDivElement>(null);
  const motionOff = useMotionOff();

  useEffect(() => {
    const el = track.current;
    if (!el || motionOff) return;
    const unit = el.firstElementChild as HTMLElement | null;
    if (!unit) return;
    let width = unit.offsetWidth;
    const ro = new ResizeObserver(() => (width = unit.offsetWidth));
    ro.observe(unit);

    let x = 0;
    let speed = 1; // multiples of SPEED, signed
    let paused = false;
    let visible = false;
    let lastY = window.scrollY;
    let lastX = NaN;
    const clock = createFrameClock();
    const host = el.parentElement!;
    const fine = window.matchMedia(FINE_POINTER).matches;
    const enter = () => fine && (paused = true);
    const leave = () => (paused = false);
    host.addEventListener("pointerenter", enter);
    host.addEventListener("pointerleave", leave);
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      clock.reset();
      lastY = window.scrollY;
    });
    io.observe(host);

    const off = subscribeToTicker((now) => {
      if (!visible) return;
      const { dt } = clock.tick(now);
      const sy = window.scrollY;
      const v = dt > 0 ? (sy - lastY) / dt : 0; // px/s of scroll
      lastY = sy;
      const dir = v < 0 ? -1 : v > 0 ? 1 : Math.sign(speed) || 1;
      const boost = Math.min(MAX_BOOST, 1 + Math.abs(v) / 600);
      const target = paused ? 0 : dir * (Math.abs(v) > 1 ? boost : 1);
      speed = damp(speed, target, Math.abs(v) > 1 || paused ? 12 : 4.6 / RECOVER_S, dt);
      x -= speed * SPEED * dt;
      if (width > 0) x = ((x % width) - width) % width;
      const rx = Math.round(x * 10) / 10;
      if (rx !== lastX) {
        lastX = rx;
        el.style.transform = `translate3d(${rx}px, 0, 0)`;
      }
    }, () => 0);
    return () => {
      off();
      ro.disconnect();
      io.disconnect();
      host.removeEventListener("pointerenter", enter);
      host.removeEventListener("pointerleave", leave);
    };
  }, [motionOff]);

  return (
    <div
      role="region"
      aria-label={label}
      data-bleed
      className={`relative flex h-strip items-center overflow-hidden ${tone === "pink" ? "bg-pink text-foreground" : "bg-tomato text-foreground" /* Ink on Tomato (owner, 2026-11-24): white read 3.1:1 */}`}
    >
      <div ref={track} className="flex pl-10 font-mono text-label font-medium uppercase will-change-transform">
        {Array.from({ length: 12 }, (_, i) => (
          <StripUnit key={i} hidden={i > 0} text={text} short={short} />
        ))}
      </div>
    </div>
  );
};
