"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "07 Archive"

import { useEffect, useRef, type ReactNode } from "react";

import { useMotionOff } from "@/hooks/use-motion-off";
import { bpOf, rootScale, SPLIT } from "@/lib/breakpoints";
import { subscribeToTicker } from "@/lib/animation/ticker";

const BAND_SHIFT = 24; // ±24 px on the covers (Animations → 07 Archive)
/** The frame's height (1440: 900, 1024: 768) — the pinned block is that, scaled. */
const FRAME_H = { xl: 900, lg: 768 } as const;

/**
 * The Archive's motion. From 1024 up the block is one screen tall and pinned:
 * the section grows by the rail's overflow (rail width − screen width) and the
 * vertical scroll through it moves the rail left and the cover bands apart.
 * Below 1024 — and on a portrait 1024 — the rail is a native swipe row
 * (scroll-snap) and nothing here runs.
 * Writes transforms only, and only when they change.
 */
export const ArchiveRail = ({ children }: { children: ReactNode }) => {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const motionOff = useMotionOff();

  useEffect(() => {
    const root = outer.current;
    const section = root?.parentElement;
    if (!root || !section) return;
    const track = root.querySelector<HTMLElement>("[data-archive-track]");
    if (!track) return;
    const bandsA = [...root.querySelectorAll<HTMLElement>('[data-band="a"]')];
    const bandsB = [...root.querySelectorAll<HTMLElement>('[data-band="b"]')];

    let travel = 0;
    let pinned = false;
    let zoom = 1;
    let last = -1;
    const content = inner.current;

    const measure = () => {
      // Pinned on 1440 and a landscape 1024; a portrait 1024 (iPad 820 × 1180)
      // runs the 768 way — natural height, a swipe row (Diana).
      pinned = window.matchMedia(SPLIT).matches;
      // 1440 / 1024: the block is the frame scaled to the page; on a screen
      // shorter than that it zooms down as a whole (cards keep the design's
      // proportions — kelder-scaling «cap the piece that grows»).
      if (content) {
        const bp = bpOf(document.documentElement.clientWidth);
        const frameH = bp === "xl" || bp === "lg" ? FRAME_H[bp] * rootScale() : 0;
        zoom = pinned && frameH > 0 ? Math.min(1, root.clientHeight / frameH) : 1;
        content.style.zoom = zoom < 1 ? String(zoom) : "";
      }
      const rendered = track.getBoundingClientRect().width;
      travel = pinned ? Math.max(0, rendered - document.documentElement.clientWidth) : 0;
      section.style.height = pinned ? `calc(var(--screen) + ${travel}px)` : "";
      last = -1;
    };

    const apply = (p: number) => {
      if (p === last) return;
      last = p;
      // The track sits inside the zoomed box: its own px are rendered × zoom.
      track.style.transform = pinned ? `translate3d(${(-p * travel) / zoom}px, 0, 0)` : "";
      const shift = motionOff || !pinned ? 0 : p * BAND_SHIFT;
      for (const b of bandsA) b.style.transform = `translate3d(${shift}px, 0, 0)`;
      for (const b of bandsB) b.style.transform = `translate3d(${-shift}px, 0, 0)`;
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(track);
    ro.observe(document.documentElement);

    const tick = () => {
      if (!pinned || travel === 0) return apply(0);
      const top = section.getBoundingClientRect().top;
      apply(Math.min(1, Math.max(0, -top / travel)));
    };
    tick();
    const off = subscribeToTicker(tick, () => 0);
    return () => {
      off();
      ro.disconnect();
      section.style.height = "";
    };
  }, [motionOff]);

  return (
    <div
      ref={outer}
      className="flex flex-col split:sticky split:top-0 split:h-frame split:justify-center split:overflow-hidden"
    >
      <div ref={inner} className="flex flex-col py-section">
        {children}
      </div>
    </div>
  );
};
