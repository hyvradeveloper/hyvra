"use client";

// 📖 Docs: obsidian/frontend/intro.md

import { animated, useSpring } from "@react-spring/web";
import { useEffect, useRef, useState } from "react";

import { useIntro } from "@/hooks/use-intro";
import { useMotionOff } from "@/hooks/use-motion-off";
import { tween } from "@/hooks/use-reveal";
import { useScroll } from "@/hooks/smooth-scroll/use-scroll";
import { fl } from "@/lib/breakpoints";

const MIN_MS = 1200; // handoff: at least 1.2 s
const EXIT_MS = 600;

/**
 * Progress tied to real loading (handoff → Прелоадер): the fonts, the first
 * screen's photo and the document's load event, a third each.
 */
const useLoadTarget = (): number => {
  const [fonts, setFonts] = useState(false);
  const [photo, setPhoto] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let alive = true;
    document.fonts.ready.then(() => alive && setFonts(true));
    const img = document.querySelector<HTMLImageElement>("#top picture img");
    if (!img || img.complete) queueMicrotask(() => alive && setPhoto(true));
    else {
      img.addEventListener("load", () => setPhoto(true), { once: true });
      img.addEventListener("error", () => setPhoto(true), { once: true });
    }
    const onLoad = () => setLoaded(true);
    if (document.readyState === "complete") onLoad();
    else window.addEventListener("load", onLoad, { once: true });
    return () => {
      alive = false;
      window.removeEventListener("load", onLoad);
    };
  }, []);
  return 10 + (fonts ? 30 : 0) + (photo ? 30 : 0) + (loaded ? 30 : 0);
};

const SEGMENTS = ["bg-pink", "bg-tomato", "bg-blue"] as const;

/**
 * Preloader (Figma 9650:7815 · 7824 · 7833 · 7842): a white screen, the Ink
 * logo block top-left, the issue top-right, the counter (Display) bottom-left
 * and a 64 px loading band across the bottom. The band fills left → right and
 * changes colour as it goes — 0–33% Pink, 33–66% Tomato, 66–100% Riso Blue —
 * each third keeps its colour (three scaleX segments).
 *
 * At 100 the counter and the band slide down (y +100%, 0.6 s ease-out), the
 * screen fades and the first screen starts at once. Reduced motion: no count,
 * a 0.3 s fade. While it counts `html[data-intro]` hides the page.
 */
export const Preloader = ({ brand, issueLine, loadingLabel }: { brand: string; issueLine: string; loadingLabel: string }) => {
  const motionOff = useMotionOff();
  const setPhase = useIntro((s) => s.setPhase);
  const setHeld = useIntro((s) => s.setHeld);
  const [gone, setGone] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const started = useRef(0);
  const target = useLoadTarget();
  const [count, setCount] = useState(0);

  const [{ p }, progressApi] = useSpring(() => ({ p: 0, config: { tension: 120, friction: 26, clamp: true } }));
  const exit = useSpring({
    row: leaving ? 1 : 0,
    fade: leaving ? 1 : 0,
    config: tween(motionOff ? 300 : EXIT_MS),
  });

  // Hold the page (hidden, start states) only once its at-rest first screen
  // has painted under this opaque screen: the hero photo's own LCP entry, or
  // — without LCP entries (Safari) or if it never comes — the photo loaded and
  // a frame later. Two bare rAFs lost this race under load on kimi.
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const html = document.documentElement;
    const hold = () => {
      if (!alive) return;
      alive = false;
      if (html.dataset.intro === "loading") html.dataset.intro = "hold";
      setHeld(true);
    };
    const img = document.querySelector<HTMLImageElement>("#top picture img");
    let po: PerformanceObserver | undefined;
    if (img && PerformanceObserver.supportedEntryTypes?.includes("largest-contentful-paint")) {
      po = new PerformanceObserver((list) => {
        if (list.getEntries().some((e) => (e as PerformanceEntry & { element?: Element }).element === img)) {
          timer = window.setTimeout(hold, 0);
        }
      });
      po.observe({ type: "largest-contentful-paint", buffered: true });
    }
    const afterPhoto = () => requestAnimationFrame(() => { timer = window.setTimeout(hold, po ? 400 : 50); });
    if (!img) afterPhoto();
    else if (img.complete) img.decode().catch(() => {}).then(afterPhoto);
    else img.addEventListener("load", () => img.decode().catch(() => {}).then(afterPhoto), { once: true });
    return () => {
      alive = false;
      po?.disconnect();
      window.clearTimeout(timer);
    };
  }, [setHeld]);

  useEffect(() => {
    started.current = performance.now();
    useScroll.getState().stop();
    return () => useScroll.getState().start();
  }, []);

  // Count towards the real target; the minimum time holds the last stretch.
  useEffect(() => {
    if (motionOff) {
      if (target >= 100) queueMicrotask(() => setCount(100));
      return;
    }
    const elapsed = performance.now() - started.current;
    const early = target >= 100 && elapsed < MIN_MS;
    const run = (to: number) =>
      progressApi.start({
        p: to,
        onChange: ({ value }) => setCount(Math.round(value.p)),
        onRest: ({ value }) => setCount(Math.round(value.p)),
      });
    run(early ? 90 : target);
    if (early) {
      const id = window.setTimeout(() => run(100), MIN_MS - elapsed);
      return () => window.clearTimeout(id);
    }
  }, [target, progressApi, motionOff]);

  useEffect(() => {
    if (count < 100 || leaving) return;
    const id = window.setTimeout(() => {
      setLeaving(true);
      delete document.documentElement.dataset.intro;
      setPhase("done");
      window.setTimeout(() => {
        setGone(true);
        useScroll.getState().start();
      }, motionOff ? 300 : EXIT_MS);
    }, motionOff ? 0 : 160);
    return () => window.clearTimeout(id);
  }, [count, leaving, motionOff, setPhase]);

  if (gone) return null;

  return (
    <animated.div
      data-preloader
      role="status"
      aria-label={`Loading ${count}%`}
      className="fixed inset-x-0 top-0 z-[55] h-dvh bg-background text-foreground"
      style={{ opacity: exit.fade.to((v) => 1 - v) }}
    >
      <script dangerouslySetInnerHTML={{ __html: "document.documentElement.dataset.intro='loading'" }} />
      <noscript>
        <style>{"[data-preloader]{display:none!important}"}</style>
      </noscript>

      <div className="flex h-header items-stretch justify-between">
        <p style={{ paddingTop: fl(26, 27, 22, 19) }} className="flex items-start bg-foreground pl-page pr-6 font-sans text-title-l font-medium text-inverse lg:w-[10.4375rem] xl:w-[15.625rem]">
          {brand}
        </p>
        <p style={{ paddingTop: fl(31, 31, 25, 21) }} className="pr-page font-mono text-label font-medium uppercase">{issueLine}</p>
      </div>

      <animated.div
        className="absolute inset-x-0 bottom-0"
        style={{ transform: exit.row.to((v) => `translate3d(0, ${v * 100}%, 0)`) }}
      >
        <p
          aria-hidden
          className="px-page pb-6 font-sans text-display font-semibold tabular-nums md:pb-8 xl:pb-10"
        >
          {count}
        </p>
        <div aria-hidden className="relative h-strip overflow-hidden bg-surface">
          {SEGMENTS.map((color, i) => (
            <animated.span
              key={color}
              className={`absolute inset-y-0 w-1/3 origin-left ${color}`}
              style={{
                left: `${(i * 100) / 3}%`,
                transform: p.to((v) => `scaleX(${Math.min(1, Math.max(0, (v / 100 - i / 3) * 3))})`),
              }}
            />
          ))}
          <p className="absolute left-page top-[1.3125rem] font-mono text-label font-medium uppercase">
            {loadingLabel}
          </p>
        </div>
      </animated.div>
    </animated.div>
  );
};
