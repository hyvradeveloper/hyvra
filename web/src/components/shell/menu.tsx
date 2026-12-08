"use client";

// 📖 Docs: obsidian/frontend/shell.md · obsidian/frontend/mobile-menus.md

import { animated, useSpring, useTrail } from "@react-spring/web";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { PinkFrame } from "@/components/frame/pink-frame";
import { useRobot } from "@/components/common/robot-view";
import type { ShellData } from "@/data/mocks/shell";
import { useBp } from "@/hooks/use-bp";
import { useMenu } from "@/hooks/use-menu";
import { useMotionOff, useStill } from "@/hooks/use-motion-off";
import { tween } from "@/hooks/use-reveal";
import { useScrollLock } from "@/hooks/use-scroll-lock";
import { scrollToHash } from "@/utils/scroll-to-hash";

const noop = () => () => {};
const OPEN_MS = 500;
const FRAME_MS = 600;
const CLOSE_MS = 300;

/**
 * Menu · Open, 768 / 390 only (Figma 9615:7933 · 9614:8767). Under the header
 * (which turns Menu into Close): a Paper screen with the pink frame (20 / 24
 * / 32 on 768, 16 / 16 / 24 on 390), Stories · Authors · Archive in H1 centred
 * with a Muted note under each, the issue in the top-left tab and
 * «Subscribe + / One issue a month» in the bottom-right one.
 *
 * Motion (Animations → Меню): the screen slides down from the top (y −100% → 0,
 * 0.5 s ease-out), the frame draws itself (0.6 s), then the items rise
 * (y 24 → 0, opacity, 60 ms apart); the tabs fade in at the end. Closing runs
 * back in 0.3 s. Esc and Close close it; a link closes it, then scrolls.
 * Scroll locked while open; focus moves in and returns to the toggle.
 * Reduced motion: a plain fade. Robot form: not rendered.
 */
export const Menu = ({ shell }: { shell: ShellData }) => {
  const robot = useRobot();
  const motionOff = useMotionOff();
  const still = useStill();
  const open = useMenu((s) => s.open);
  const setOpen = useMenu((s) => s.setOpen);
  const bp = useBp();
  const mounted = useSyncExternalStore(noop, () => true, () => false);
  const [rendered, setRendered] = useState(false);
  const [framePlay, setFramePlay] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);

  // 1024 and up show the inline nav: a menu left open while widening closes.
  useEffect(() => {
    if (open && (bp === "lg" || bp === "xl")) setOpen(false);
  }, [bp, open, setOpen]);

  useScrollLock(open);

  const slide = useSpring({
    y: open ? 0 : -100,
    opacity: open ? 1 : 0,
    config: tween(open ? OPEN_MS : CLOSE_MS),
    immediate: false,
    onStart: () => {
      if (open) setRendered(true);
    },
    onRest: () => {
      if (!useMenu.getState().open) {
        setRendered(false);
        setFramePlay(false);
      }
    },
  });

  useEffect(() => {
    if (!open) return;
    lastFocus.current = document.activeElement as HTMLElement | null;
    const t = window.setTimeout(() => setFramePlay(true), motionOff ? 0 : OPEN_MS * 0.6);
    const raf = requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>("a")?.focus({ preventScroll: true }));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(t);
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
      lastFocus.current?.focus({ preventScroll: true });
    };
  }, [open, motionOff, setOpen]);

  const trail = useTrail(shell.nav.length, {
    opacity: framePlay && open ? 1 : 0,
    y: framePlay && open ? 0 : 24,
    delay: framePlay && open && !motionOff ? FRAME_MS : 0,
    immediate: !open,
    config: tween(500),
  });

  if (robot || !mounted) return null;

  const go = (href: string) => (e: React.MouseEvent) => {
    setOpen(false);
    if (!href.startsWith("#")) return;
    e.preventDefault();
    window.setTimeout(() => {
      scrollToHash(href, motionOff);
    }, CLOSE_MS);
  };

  const small = bp === "base";

  return createPortal(
    <animated.div
      id="site-menu"
      ref={panel}
      role="dialog"
      aria-modal="true"
      aria-label="Menu"
      inert={!open}
      className="fixed inset-x-0 top-header z-30 h-[calc(100dvh-var(--header-height))] overflow-y-auto overscroll-contain bg-menu-surface pb-[env(safe-area-inset-bottom)] text-foreground lg:hidden"
      style={{
        visibility: rendered || open ? "visible" : "hidden",
        opacity: still ? slide.opacity : 1,
        transform: still ? "none" : slide.y.to((v) => `translate3d(0, ${v}%, 0)`),
      }}
    >
      <div className="relative h-full min-h-[30rem]">
        <PinkFrame
          className="inset-5 max-md:inset-4"
          stroke={small ? 16 : 24}
          radius={small ? 16 : 24}
          pad={small ? 24 : 32}
          play={framePlay}
          instant={still}
          duration={FRAME_MS}
          topLeft={
            <p>
              {shell.issue[0]}
              <br />
              {shell.issue[1]}
            </p>
          }
          bottomRight={
            <a href={shell.subscribe.href} onClick={go(shell.subscribe.href)} className="focus-ring block rounded-[0.125rem]">
              {shell.menuNote[0]}
              <br />
              {shell.menuNote[1]}
            </a>
          }
        />
        <nav aria-label="Menu" className="absolute inset-0 flex items-center justify-center px-page">
          <ul className="flex flex-col items-center gap-10 text-center md:gap-12">
            {shell.nav.map((item, i) => (
              <animated.li
                key={item.href}
                style={{ opacity: trail[i].opacity, transform: trail[i].y.to((v) => `translate3d(0, ${v}px, 0)`) }}
              >
                <a href={item.href} onClick={go(item.href)} className="focus-ring group flex flex-col items-center gap-2 rounded-[0.125rem]">
                  <span className="font-sans text-h1 font-semibold">{item.label}</span>
                  <span className="font-mono text-label font-medium uppercase text-muted">{item.note}</span>
                </a>
              </animated.li>
            ))}
          </ul>
        </nav>
      </div>
    </animated.div>,
    document.body,
  );
};
