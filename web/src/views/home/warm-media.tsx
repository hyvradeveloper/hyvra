"use client";

// 📖 Docs: obsidian/meta/optimization-history.md → "Warm the lazy images after load"

import { useEffect } from "react";

import { useRobot } from "@/components/common/robot-view";

/**
 * Brings the page's lazy images in after `load`, in idle time, two at a time,
 * and decodes them — so the first scroll down the page does not fetch and
 * decode them in the frames that reveal them (fleet: herbier-blanc, leeward).
 *
 * Desktop Safari dropped 90–130 ms frames as Stories / Topics / Latest
 * scrolled in (gpu / raster, main thread idle), 1 run in 2.
 *
 * Each lazy `<img>` goes eager at low priority, so it fetches the very
 * candidate its `<picture>` picks, then `decode()` — the part that costs a
 * frame. Images with no box (a breakpoint's hidden variant) are skipped. It
 * runs after `load`, so it never competes with the hero photo (the LCP).
 */

const IN_FLIGHT = 2;

const willRender = (img: HTMLImageElement) => img.offsetWidth > 0 || img.offsetHeight > 0;

const whenIdle = (run: () => void) => {
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 2000 });
  else setTimeout(run, 200);
};

const warm = async (isCancelled: () => boolean) => {
  const lazy = [...document.querySelectorAll<HTMLImageElement>('img[loading="lazy"]')].filter(willRender);
  for (let i = 0; i < lazy.length && !isCancelled(); i += IN_FLIGHT) {
    await Promise.all(
      lazy.slice(i, i + IN_FLIGHT).map((img) => {
        img.setAttribute("fetchpriority", "low");
        img.loading = "eager";
        return img.decode().catch(() => {});
      }),
    );
  }
};

export function WarmMedia() {
  const robot = useRobot();

  useEffect(() => {
    if (robot) return;
    let cancelled = false;
    const start = () => whenIdle(() => void warm(() => cancelled));
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
    return () => {
      cancelled = true;
      window.removeEventListener("load", start);
    };
  }, [robot]);

  return null;
}
