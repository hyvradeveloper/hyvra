"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "01 Hero"

import { animated, useSpring, useTrail } from "@react-spring/web";
import { ArtImage } from "@/components/ui/photo";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { MaskLine } from "@/components/common/mask-line";
import { PinkFrame } from "@/components/frame/pink-frame";
import { ArrowLink } from "@/components/ui/arrow-link";
import { Label } from "@/components/ui/label";
import { heroData } from "@/data/mocks/hero";
import { useBp } from "@/hooks/use-bp";
import { useIntro } from "@/hooks/use-intro";
import { useStill } from "@/hooks/use-motion-off";
import { tween } from "@/hooks/use-reveal";
import { BP_MIN, FINE_POINTER, fl, rootScale, SPLIT } from "@/lib/breakpoints";

const noop = () => () => {};
/** Slow zoom only with a mouse on the 1440 layout (Касание / 1024 и ниже: без наезда). */

/** The text column under the header in the frame (900 − 84 / 768 − 84), design px. */
const COLUMN = { xl: 816, lg: 684 } as const;
/** Below this the column would be too small to read: the contents table goes instead. */
const MIN_FIT = 0.6;

/** Timeline after the preloader (Animations → Первый экран), ms. */
const T = {
  title: 100, // «Out loud», lines 120 apart, 0.8 s each
  after: 400, // kicker, link, contents: 300 after the title starts
  photo: 200, // clip reveal, 1 s
  frame: 900, // draws 0.8 s, from the top tab clockwise
};

const useIntroDone = () => {
  const still = useStill();
  return useIntro((s) => s.phase === "done") || still;
};

/**
 * 01 Hero — exactly one screen (100svh: top to top, bottom to bottom, 40 at
 * least between the text and the contents table).
 *
 * 1440 / 1024: the issue on the left (cols 1–6) — kicker, «Out loud»
 * (Display, set by the letter's edge, not the text box), Read the issue, and
 * the contents table at the bottom. On a screen shorter than the frame the
 * column zooms down as a whole, so it is always the frame, smaller. On the right, from col 7 to the edge and from the
 * header to the bottom: the video in the pink frame with the sliced G.
 * 768 / 390 — and a portrait 1024 (iPad 820 × 1180, `split:` off): the text
 * centred, the video full width under the link.
 *
 * The video (8 s loop, muted) plays over its poster — the photo from the
 * frame; without it (error, reduced motion) the photo stays. The frame and the
 * G sit over it and don't move.
 */
export const Hero = () => {
  const { kicker, title, link, tocLabel, toc, media, tabs } = heroData;
  const done = useIntroDone();
  const bp = useBp();
  const still = useStill();
  const [videoOk, setVideoOk] = useState(true);
  const zoomable = useSyncExternalStore(
    noop,
    () => window.matchMedia(FINE_POINTER).matches && window.innerWidth >= BP_MIN.xl,
    () => false,
  );
  const zoom = zoomable && !still;
  const videoRef = useRef<HTMLVideoElement>(null);
  // The clip (1.4 MB) and its poster mount after the window's load: fetched
  // during load they shared the phone's bandwidth with the LCP photo, and the
  // preloader covers the page until load anyway. The photo underneath is the
  // same frame, so nothing visible changes.
  const pageLoaded = useSyncExternalStore(
    (cb) => {
      window.addEventListener("load", cb);
      return () => window.removeEventListener("load", cb);
    },
    () => document.readyState === "complete",
    () => false,
  );
  const columnRef = useRef<HTMLDivElement>(null);
  // 1440 / 1024: the column is the frame's column scaled to the screen. On a
  // screen shorter than the frame (most laptop windows) it zooms down as a
  // whole — title, link and the contents table keep the frame's proportions
  // (kelder-scaling: «cap the piece that grows»). `fit.h` is its height before
  // the zoom, so after it the column ends exactly at the bottom.
  const [fit, setFit] = useState<{ zoom: number; h: number; toc: boolean } | null>(null);
  useEffect(() => {
    const col = columnRef.current;
    if (!col) return;
    const measure = () => {
      // Stacked (768 arrangement, incl. a portrait 1024): no column to fit.
      if ((bp !== "xl" && bp !== "lg") || !window.matchMedia(SPLIT).matches) return setFit(null);
      const k = rootScale();
      const avail = col.clientHeight - (parseFloat(getComputedStyle(col).paddingTop) || 0);
      const zoom = Math.min(1, avail / (COLUMN[bp] * k));
      if (zoom >= MIN_FIT) return setFit({ zoom, h: avail / zoom, toc: true });
      // Too short even scaled: keep the type readable, drop the table.
      setFit({ zoom: 1, h: avail, toc: false });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(col);
    return () => ro.disconnect();
  }, [bp]);


  // Plays only while the hero is on screen: off screen the 8 s loop kept
  // decoding behind the page (a 60–155 ms GPU frame further down, Chrome and
  // Safari, 1–2 runs in 3). Out of view nobody sees it stop.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || still) return;
    const io = new IntersectionObserver(([e]) => {
      if (e.isIntersecting) v.play().catch(() => setVideoOk(false));
      else v.pause();
    });
    io.observe(v);
    return () => io.disconnect();
  }, [still, done, pageLoaded]);

  const after = useSpring({
    opacity: done ? 1 : 0,
    y: done ? 0 : 16,
    delay: done && !still ? T.after : 0,
    immediate: still,
    config: tween(600),
  });
  const rows = useTrail(toc.length + 1, {
    opacity: done ? 1 : 0,
    y: done ? 0 : 16,
    rule: done ? 1 : 0,
    delay: done && !still ? T.after + 120 : 0,
    immediate: still,
    config: tween(600),
  });
  // Served at rest (clip 0) and painted under the opaque preloader, so the
  // photo is the LCP at first paint; once that paint is reported (`held`) it
  // jumps to its start state, still covered, and plays the same reveal.
  const held = useIntro((s) => s.held);
  const reveal = useSpring({
    clip: done || !held ? 0 : 100,
    delay: done && !still ? T.photo : 0,
    immediate: still || !done,
    config: tween(1000),
  });
  const zoomSpring = useSpring({
    // No zoom (touch, ≤1024, still): the photo rests at 1.
    s: zoom && !done ? 1.06 : 1,
    delay: zoom && done ? T.photo : 0,
    immediate: !zoom,
    config: tween(8000),
  });


  const small = bp === "base";

  return (
    <section id="top" aria-label="Hyvra Neobank product introduction" data-bleed className="relative h-frame overflow-hidden">
      <div className="mx-auto flex h-full max-w-ceiling flex-col split:flex-row">
        {/* Text column */}
        <div ref={columnRef} data-hero-column className="flex shrink-0 flex-col px-page pt-header text-center split:w-[calc(var(--page-margin)+var(--col)*6+var(--gutter)*5)] split:pr-0 split:text-left">
          {/* Before the fit is measured (server HTML, the robot form, a slow
              hydration) the column already fills the frame (`split:flex-1`), so
              the contents table sits at the bottom from the first paint; the
              fit then only zooms on short screens. It used to start content-
              tall and drop the table ~200 px at hydration (PSI desktop CLS 0.035). */}
          <div
            className="flex flex-col items-center pt-intro split:flex-1 split:items-start split:pb-5 xl:pb-[2.4375rem]"
            style={fit ? { height: fit.h, zoom: fit.zoom, flex: "none" } : undefined}
          >
          <animated.div style={{ opacity: after.opacity, transform: after.y.to((v) => `translate3d(0, ${v}px, 0)`) }}>
            <Label as="p">{kicker}</Label>
          </animated.div>

          <h1
            className="hyvra-display flex flex-col font-sans text-display font-semibold"
            style={{ marginTop: fl(9, 15, 11, 11), marginLeft: fl(-3, -4, 0, 0) }}
          >
            {title.map((line, i) => (
              <MaskLine key={line} show={done} instant={still} delay={T.title + i * 120}>
                {line}
              </MaskLine>
            ))}
          </h1>

          <animated.div
            style={{
              marginTop: fl(38, 48, 40, 32),
              opacity: after.opacity,
              transform: after.y.to((v) => `translate3d(0, ${v}px, 0)`),
            }}
          >
            <ArrowLink href={link.href}>{link.label}</ArrowLink>
          </animated.div>

          {/* Contents — 1440 / 1024, at the bottom; 40 at least above it. */}
          <nav
            aria-label={tocLabel}
            className={`mt-auto hidden w-full pt-10 ${fit?.toc === false ? "" : "split:block"}`}
          >
            <animated.div style={{ opacity: rows[0].opacity }}>
              <Label as="p" className="text-muted">
                {tocLabel}
              </Label>
            </animated.div>
            <ol className="mt-4">
              {toc.map((row, i) => (
                <li key={row.number} className="relative">
                  <animated.span
                    aria-hidden
                    className="absolute inset-x-0 top-0 h-px origin-left bg-foreground"
                    style={{ transform: rows[i].rule.to((v) => `scaleX(${v})`) }}
                  />
                  <animated.a
                    href={row.href}
                    className="focus-ring group grid h-[3.625rem] grid-cols-[calc(var(--col)+var(--gutter))_1fr_auto] items-center pt-px split:grid-cols-[calc(var(--col)+var(--gutter))_1fr_auto]"
                    style={{ opacity: rows[i].opacity, transform: rows[i].y.to((v) => `translate3d(0, ${v}px, 0)`) }}
                  >
                    <Label className="translate-y-px">{row.number}</Label>
                    <span className="relative justify-self-start font-sans text-body-m font-medium">
                      {row.title}
                      <span
                        aria-hidden
                        className="absolute inset-x-0 -bottom-px h-px origin-left scale-x-0 bg-current transition-transform duration-[var(--duration-swap)] ease-appear group-hover:scale-x-100"
                      />
                    </span>
                    <Label className="translate-y-px">{row.time}</Label>
                  </animated.a>
                </li>
              ))}
              <li aria-hidden className="relative h-px">
                <animated.span
                  className="absolute inset-0 origin-left bg-foreground"
                  style={{ transform: rows[toc.length].rule.to((v) => `scaleX(${v})`) }}
                />
              </li>
            </ol>
          </nav>
          </div>
        </div>

        {/* Media: 1440 / 1024 from col 7 to the content edge (held at 1920 — the photo never stretches past it), header to bottom; below, full width under the link. */}
        <div className="relative mt-stack min-h-0 flex-1 split:ml-gutter split:mt-header">
          <animated.div
            className="absolute inset-0 overflow-hidden bg-surface"
            style={{ clipPath: reveal.clip.to((v) => `inset(${v}% 0 0 0)`) }}
          >
            <animated.div className="absolute inset-0" style={{ transform: zoomSpring.s.to((s) => `scale(${s})`) }}>
              {/* The Figma photo per frame (crop + colour as designed); the video plays over it. */}
              <ArtImage art={{ dir: "/assets/hero", name: "photo-wallstreet", frames: [390, 768, 1024, 1440] }} alt={media.alt} className="grayscale" priority stackedTablet />
              {media.video && !still && videoOk && pageLoaded && (
                <video
                  ref={videoRef}
                  className="absolute inset-0 size-full object-cover"
                  src={media.video}
                  poster={media.poster}
                  autoPlay
                  muted
                  loop
                  playsInline
                  preload="auto"
                  aria-hidden
                  onError={() => setVideoOk(false)}
                />
              )}
            </animated.div>
          </animated.div>

          <PinkFrame
            // Figma: 1440 — 20 from the edges (25 at the bottom), stroke 25,
            // square tabs, 40 round the labels; 1024 / 768 — 20 / 24 / 32,
            // round tabs; 390 — 16 / 16 / 24.
            className="inset-4 md:inset-5 xl:bottom-[1.5625rem]"
            stroke={small ? 16 : bp === "xl" ? 25 : 24}
            radius={small ? 16 : 24}
            tabRadius={bp === "xl" ? 0 : undefined}
            pad={small ? 24 : bp === "xl" ? 40 : 32}
            play={done}
            instant={still}
            delay={T.frame}
            topLeft={
              <p>
                {tabs.topLeft[0]}
                <br />
                {tabs.topLeft[1]}
              </p>
            }
            bottomRight={
              <a href={link.href} className="focus-ring block rounded-[0.125rem]">
                {tabs.bottomRight[0]}
                <br />
                {tabs.bottomRight[1]}
              </a>
            }
          />


        </div>
      </div>
    </section>
  );
};
