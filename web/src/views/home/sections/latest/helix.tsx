"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "05 Latest" · obsidian/frontend/webgl-scenes.md

import { useEffect, useRef } from "react";

import type { HelixCard } from "@/data/mocks/latest";
import { useBp } from "@/hooks/use-bp";
import { useMotionOff, useStill } from "@/hooks/use-motion-off";
import { subscribeToTicker } from "@/lib/animation/ticker";
import { FINE_POINTER, FRAME, rootScale, type Bp } from "@/lib/breakpoints";
import { createDrawGate, createFrameClock, perFrame } from "@/lib/scene/per-frame";
import { keepSceneAlive, watchContext } from "@/lib/scene/webgl-context";
import { scrollToHash } from "@/utils/scroll-to-hash";

import { CARD_LAYOUT, drawCards } from "./card-textures";
import { createHelixScene, PERSPECTIVE, type CardPose, type HelixGeometry } from "./helix-scene";

/**
 * The spiral per frame, design px (Figma 05 Latest: slots rotateY(−140° + 40°·i),
 * translateZ R, each slot `step` higher; slot 1's centre `first` below the
 * column's pivot, the pivot `pivotY` from the block's top). Scaled with the
 * page at run time.
 */
const GEOMETRY: Record<Bp, Omit<HelixGeometry, "perspective">> = {
  xl: { radius: 400, height: 1216, step: 22, first: 465, pivotY: 536, slots: 36, angle: 40 },
  lg: { radius: 320, height: 1237, step: 18, first: 286.5, pivotY: 618.5, slots: 36, angle: 40 },
  md: { radius: 280, height: 1132, step: 16, first: 283, pivotY: 566, slots: 36, angle: 40 },
  base: { radius: 140, height: 890, step: 18, first: 223, pivotY: 445, slots: 24, angle: 60 },
};

/** Idle: 360° in 24 s. */
const IDLE_DEG = 360 / 24;
/** Scroll: angle += speed × 0.15 (degrees per px). */
const SCROLL_DEG = 0.15;
const LERP = 0.08;
/** Drag: slots per px. */
const DRAG_GAIN = 1 / 90;
const INERTIA_S = 1.2;
const HOVER_MS = 300;

/**
 * The helix canvas over the Latest block. The spiral itself never moves: the
 * cards crawl along it like a screw, slot to slot (40° round, one `step` up),
 * and wrap from the top back to the bottom behind the column, where they
 * can't be seen. At rest (travel 0 — reduced motion, robot still) it is the
 * Figma frame exactly.
 *
 * Travel comes from the idle crawl (9 slots / 24 s, a full turn), the scroll
 * (scroll down → the cards rise; speed × 0.15°, eased 0.08) and a horizontal
 * drag or swipe (1.2 s of inertia after release). Mouse hover brings a card
 * forward (+24 z, ×1.04, 0.3 s) with «Read →»; a click opens it. Draws only
 * while on screen. The canvas is a picture — the posts are a real list next to it.
 */
export const Helix = ({ cards }: { cards: HelixCard[] }) => {
  const box = useRef<HTMLDivElement>(null);
  const bp = useBp();
  const motionOff = useMotionOff();
  const still = useStill();

  useEffect(() => {
    const container = box.current;
    if (!container) return;
    const layout = CARD_LAYOUT[bp];
    const design = GEOMETRY[bp];
    const fine = window.matchMedia(FINE_POINTER).matches;

    return keepSceneAlive({
      container,
      build: async ({ onContextChange }) => {
        const canvas = document.createElement("canvas");
        canvas.className = "absolute inset-0 size-full";
        canvas.setAttribute("aria-hidden", "true");
        container.appendChild(canvas);
        let scene: ReturnType<typeof createHelixScene>;
        try {
          scene = createHelixScene(canvas);
        } catch (e) {
          canvas.remove();
          throw e;
        }
        // A restored context keeps none of the old program, buffers or
        // textures: once lost, this scene is broken for good and gets rebuilt
        // (drawing on with the old objects left the spiral blank).
        let lost = false;
        const stopWatch = watchContext(canvas, (event) => {
          if (event === "lost") lost = true;
          onContextChange();
        });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        // The page's scale (root font-size / 16) turns design px into CSS px.
        let k = rootScale();
        const scaled = (): HelixGeometry => ({
          radius: design.radius * k,
          height: design.height * k,
          step: design.step * k,
          first: design.first * k,
          pivotY: design.pivotY * k,
          slots: design.slots,
          angle: design.angle,
          perspective: PERSPECTIVE * k,
        });
        let g = scaled();
        // Photo cards wear their Figma render for this frame (photo + tag, colour as designed).
        // 390 carries 24 cards on its spiral, the others 36 (the first ones, same order).
        const used = cards.slice(0, design.slots);
        const photos = used.map((c, i) =>
          c.kind === "photo" ? `/assets/latest/${FRAME[bp]}/slot-${String(i + 1).padStart(2, "0")}.webp` : null,
        );
        scene.setTextures(await drawCards(used, photos, layout, Math.min(4, dpr * k * 1.5)));

        const poses: CardPose[] = used.map((_, i) => ({ slot: i, width: layout.width(i) * k, lift: 0, scale: 1 }));
        const hoverT = used.map(() => 0);
        let travel = 0; // slots along the screw
        let scrollTarget = 0;
        let scrollEased = 0;
        let dragVel = 0; // slots / s after release
        let dragging = false;
        let lastX = 0;
        let lastMoveT = 0;
        let moved = 0;
        let lastScroll = window.scrollY;
        let hovered = -1;
        let pointer: { x: number; y: number } | null = null;
        let w = 0;
        let h = 0;
        let visible = false;
        const clock = createFrameClock();
        const gate = createDrawGate(fine);

        const size = () => {
          const r = container.getBoundingClientRect();
          const nk = rootScale();
          if (Math.round(r.width) === w && Math.round(r.height) === h && nk === k) return;
          w = Math.round(r.width);
          h = Math.round(r.height);
          k = nk;
          g = scaled();
          poses.forEach((p, i) => (p.width = layout.width(i) * k));
          scene.resize(w, h, dpr);
          gate.force();
        };
        size();
        const ro = new ResizeObserver(size);
        ro.observe(container);

        const n = design.slots;
        const place = () => {
          const t = travel + scrollEased;
          for (let i = 0; i < poses.length; i++) {
            poses[i].slot = (((i + t) % n) + n) % n;
            const e = hoverT[i] * hoverT[i] * (3 - 2 * hoverT[i]);
            poses[i].lift = 24 * k * e;
            poses[i].scale = 1 + 0.04 * e;
          }
        };
        const render = () => {
          place();
          scene.draw(poses, 0, layout.height * k, g);
        };
        render();

        const local = (e: PointerEvent) => {
          const r = container.getBoundingClientRect();
          return { x: e.clientX - r.left, y: e.clientY - r.top };
        };
        const onDown = (e: PointerEvent) => {
          if (motionOff) return;
          dragging = true;
          dragVel = 0;
          moved = 0;
          lastX = e.clientX;
          lastMoveT = performance.now();
          container.setPointerCapture(e.pointerId);
          container.style.cursor = "grabbing";
        };
        const onMove = (e: PointerEvent) => {
          pointer = local(e);
          if (!dragging) return;
          const now = performance.now();
          const dx = e.clientX - lastX;
          lastX = e.clientX;
          moved += Math.abs(dx);
          const ds = (dx / k) * DRAG_GAIN;
          travel += ds;
          dragVel = ds / Math.max(0.008, (now - lastMoveT) / 1000);
          lastMoveT = now;
          gate.force();
        };
        const onUp = (e: PointerEvent) => {
          if (container.hasPointerCapture(e.pointerId)) container.releasePointerCapture(e.pointerId);
          dragging = false;
          container.style.cursor = "";
          if (performance.now() - lastMoveT > 80) dragVel = 0;
        };
        const onLeave = () => {
          pointer = null;
        };
        const onClick = () => {
          if (moved > 6) return;
          if (hovered >= 0 && !scrollToHash(cards[hovered].href, motionOff)) window.location.hash = cards[hovered].href.replace(/^#/, "");
        };
        container.addEventListener("pointerdown", onDown);
        container.addEventListener("pointermove", onMove);
        container.addEventListener("pointerup", onUp);
        container.addEventListener("pointercancel", onUp);
        container.addEventListener("pointerleave", onLeave);
        container.addEventListener("click", onClick);

        const io = new IntersectionObserver(([entry]) => {
          visible = entry.isIntersecting;
          clock.reset();
          lastScroll = window.scrollY;
        });
        io.observe(container);

        const tick = (now: number) => {
          if (!visible) return;
          const { dt } = clock.tick(now);
          if (!motionOff) {
            const sy = window.scrollY;
            scrollTarget += (((sy - lastScroll) / k) * SCROLL_DEG) / design.angle;
            lastScroll = sy;
            scrollEased += (scrollTarget - scrollEased) * perFrame(LERP, dt);
            if (!dragging) {
              travel += (IDLE_DEG / design.angle) * dt;
              if (dragVel !== 0) {
                travel += dragVel * dt;
                dragVel *= Math.exp(-dt * (4.6 / INERTIA_S)); // ~1% left after 1.2 s
                if (Math.abs(dragVel) < 0.001) dragVel = 0;
              }
            }
            const next = fine && pointer && !dragging ? scene.pick(pointer.x, pointer.y, poses, 0, layout.height * k, g) : -1;
            if (next !== hovered) {
              hovered = next;
              if (next >= 0) container.dataset.cursor = "Read →";
              else delete container.dataset.cursor;
            }
            const step = (dt * 1000) / HOVER_MS;
            for (let i = 0; i < hoverT.length; i++) {
              hoverT[i] = i === hovered ? Math.min(1, hoverT[i] + step) : Math.max(0, hoverT[i] - step);
            }
          }
          if (gate.shouldDraw(dt)) render();
        };
        const off = subscribeToTicker(tick, () => 0);

        return {
          isBroken: () => lost || scene.gl.isContextLost(),
          frames: motionOff ? undefined : scene.frames,
          dispose: () => {
            off();
            io.disconnect();
            ro.disconnect();
            stopWatch();
            container.removeEventListener("pointerdown", onDown);
            container.removeEventListener("pointermove", onMove);
            container.removeEventListener("pointerup", onUp);
            container.removeEventListener("pointercancel", onUp);
            container.removeEventListener("pointerleave", onLeave);
            container.removeEventListener("click", onClick);
            delete container.dataset.cursor;
            scene.dispose();
            canvas.remove();
          },
        };
      },
    });
  }, [bp, cards, motionOff]);

  return (
    <div
      ref={box}
      aria-hidden
      className={`absolute inset-0 touch-pan-y select-none ${still ? "" : "cursor-grab"}`}
    />
  );
};
