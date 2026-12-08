"use client";

// 📖 Docs: obsidian/frontend/shell.md

import Image from "next/image";
import { SocialButtons } from "@/components/ui/social-buttons";
import { animated, useSpring, useTrail } from "@react-spring/web";
import { useEffect, useRef, useState } from "react";

import { UnderLine } from "@/components/ui/arrow-link";
import type { ShellData } from "@/data/mocks/shell";
import { useIntro } from "@/hooks/use-intro";
import { useMenu } from "@/hooks/use-menu";
import { useMotionOff, useStill } from "@/hooks/use-motion-off";
import { tween } from "@/hooks/use-reveal";
import { subscribeToTicker } from "@/lib/animation/ticker";
import { fl } from "@/lib/breakpoints";

/** Text top in the bar, as Figma places it (26 / 27 / 22 / 19 — floored, not centred). */
const HEADER_TEXT_TOP = fl(26, 27, 22, 19);

const ITEM = "focus-ring-inverse group relative rounded-[0.125rem] font-sans text-title-l font-medium whitespace-nowrap";

/** The section the reader is in: the last one whose top has passed a third of the screen. */
const currentSection = (hrefs: readonly string[]): string | null => {
  let current: string | null = null;
  for (const href of hrefs) {
    const el = document.getElementById(href.slice(1));
    if (el && el.getBoundingClientRect().top <= window.innerHeight / 3) current = href;
  }
  return current;
};

/**
 * Header (01 Hero → Header): a Tomato bar 84 / 84 / 72 / 64 with the Ink
 * logo block on the left (250 / 167 wide on 1440 / 1024, hugging its text
 * below). 1440 / 1024: Stories · Authors · Archive centred, Subscribe + on the
 * right. 768: Menu and Subscribe + on the right; 390: Menu only.
 *
 * Sticky: scrolling down past the first screen slides it away (y −100%),
 * scrolling up brings it back, 0.3 s ease-out. Entrance after the preloader:
 * opacity 0→1, y −8→0, 0.5 s; the items 60 ms apart.
 * Past 1920 it stays full width with 1440 sizes (stepped values, not scaled).
 */
export const Header = ({ shell }: { shell: ShellData }) => {
  const motionOff = useMotionOff();
  const still = useStill();
  const introDone = useIntro((s) => s.phase === "done") || still;
  const menuOpen = useMenu((s) => s.open);
  const setMenuOpen = useMenu((s) => s.setOpen);
  const [current, setCurrent] = useState<string | null>(null);
  const hidden = useRef(false);

  const [{ y }, api] = useSpring(() => ({ y: 0, config: tween(300) }));

  const enter = useSpring({
    from: { opacity: 0, y: -8 },
    to: introDone ? { opacity: 1, y: 0 } : { opacity: 0, y: -8 },
    immediate: still,
    config: tween(500),
  });
  const items = useTrail(shell.nav.length + 2, {
    from: { opacity: 0, y: -8 },
    to: introDone ? { opacity: 1, y: 0 } : { opacity: 0, y: -8 },
    immediate: still,
    delay: 120,
    config: tween(500),
  });

  useEffect(() => {
    let last = window.scrollY;
    const hrefs = shell.nav.map((n) => n.href);
    let lastCurrent: string | null = null;
    return subscribeToTicker(() => {
      const sy = window.scrollY;
      const now = currentSection(hrefs);
      if (now !== lastCurrent) {
        lastCurrent = now;
        setCurrent(now);
      }
      const delta = sy - last;
      if (Math.abs(delta) < 4) return;
      last = sy;
      // Over the first screen the header always shows.
      const hero = document.getElementById("top");
      const pastHero = hero ? sy > hero.offsetHeight : sy > window.innerHeight;
      const hide = delta > 0 && pastHero && !useMenu.getState().open;
      if (hide === hidden.current) return;
      hidden.current = hide;
      api.start({ y: hide ? -100 : 0, immediate: motionOff });
    }, () => 0);
  }, [api, motionOff, shell.nav]);

  const MenuToggle = (
    <button
      type="button"
      aria-expanded={menuOpen}
      aria-controls="site-menu"
      onClick={() => setMenuOpen(!menuOpen)}
      className={`${ITEM} order-1 grid lg:hidden`}
    >
      {/* Menu ↔ Close crossfade 0.2 s, both in one cell so the width holds. */}
      <span
        aria-hidden={menuOpen}
        className={`col-start-1 row-start-1 text-right transition-opacity duration-[var(--duration-fade)] ${menuOpen ? "opacity-0" : "opacity-100"}`}
      >
        {shell.menuLabel}
      </span>
      <span
        aria-hidden={!menuOpen}
        className={`col-start-1 row-start-1 text-right transition-opacity duration-[var(--duration-fade)] ${menuOpen ? "opacity-100" : "opacity-0"}`}
      >
        {shell.closeLabel}
      </span>
      <UnderLine className="top-[2.0625rem] bottom-auto h-0.5" />
    </button>
  );

  // Ink on Tomato (owner, 2026-11-24): Paper read 2.85:1 (A11y). The logo block stays Paper on Ink.
  return (
    <animated.header
      data-site-header
      className="fixed inset-x-0 top-0 z-40 h-header text-foreground"
      // Hidden = −100% and 4 px more: the scaled height is fractional (64 × 0.949 =
      // 60.7 px), and exactly −100% left its last row on screen as a coral hairline.
      style={{ transform: y.to((v) => `translate3d(0, calc(${v}% + ${(v / 100) * 4}px), 0)`) }}
    >
      <animated.div
        className="relative flex h-full items-stretch bg-tomato"
        style={{ opacity: enter.opacity, transform: enter.y.to((v) => `translate3d(0, ${v}px, 0)`) }}
      >
        <a
          href={shell.homeHref}
          aria-label="Hyvra Neobank home"
          style={{ paddingTop: HEADER_TEXT_TOP }}
          className="focus-ring-inverse flex shrink-0 items-start bg-foreground text-inverse pl-page pr-6 font-sans text-title-l font-medium whitespace-nowrap -outline-offset-4 lg:w-[10.4375rem] xl:w-[15.625rem]"
        >
          <Image src="/hyvra-mark.svg" alt="" width={28} height={28} className="mr-2 h-7 w-7 shrink-0" />{shell.brand}
        </a>

        {/* 1440 / 1024: the sections, centred in the bar. */}
        <nav aria-label="Main" className="absolute left-1/2 hidden -translate-x-1/2 lg:block" style={{ top: HEADER_TEXT_TOP }}>
          <ul className="flex gap-8">
            {shell.nav.map((item, i) => (
              <animated.li
                key={item.href}
                style={{ opacity: items[i].opacity, transform: items[i].y.to((v) => `translate3d(0, ${v}px, 0)`) }}
              >
                <a href={item.href} aria-current={current === item.href ? "true" : undefined} className={`${ITEM} inline-block`}>
                  {item.label}
                  <UnderLine current={current === item.href} className="top-[2.0625rem] bottom-auto h-0.5" />
                </a>
              </animated.li>
            ))}
          </ul>
        </nav>

        <animated.div
          className="ml-auto flex items-start gap-8 pr-page"
          style={{ opacity: items[shell.nav.length].opacity, paddingTop: HEADER_TEXT_TOP }}
        >
          <a
            href={shell.subscribe.href}
            className={`${ITEM} order-2 hidden ${menuOpen ? "lg:inline-block" : "md:inline-block"}`}
          >
            {shell.subscribe.label}
            <UnderLine className="top-[2.0625rem] bottom-auto h-0.5" />
          </a>
          <SocialButtons className="order-1 hidden xl:flex" />
          {MenuToggle}
        </animated.div>
      </animated.div>
    </animated.header>
  );
};
