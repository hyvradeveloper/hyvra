"use client";

// 📖 Docs: obsidian/frontend/home-blocks.md → "07 Archive"

import { useEffect, useRef, useState } from "react";

import { UP_TO } from "@/lib/breakpoints";

const FRAMES = [
  { frame: "390", media: UP_TO.base },
  { frame: "768", media: UP_TO.md },
  { frame: "1024", media: UP_TO.lg },
] as const;

/**
 * The sliced letter of an Archive card (per-frame SVG, panel included). On
 * card hover (States 9637:7805) its three slices move apart by ±6: the top
 * slice up, the full glyph down. The slices are found from the SVG itself —
 * the empty rows between its ink bands — and drawn as three clipped copies.
 * Until they are found (or if the letter doesn't split in three) it is one
 * image, at rest exactly as before.
 */
export const LetterSlices = ({ letter }: { letter: string }) => {
  const img = useRef<HTMLImageElement>(null);
  const [cuts, setCuts] = useState<[number, number] | null>(null);
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    const el = img.current;
    if (!el) return;
    const find = () => {
      const url = el.currentSrc || el.src;
      if (!url || !el.naturalWidth) return;
      const w = el.naturalWidth;
      const h = el.naturalHeight;
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(el, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      const ink: boolean[] = [];
      for (let y = 0; y < h; y++) {
        let dark = false;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          if (data[i + 3] > 128 && data[i] < 90 && data[i + 1] < 90 && data[i + 2] < 90) {
            dark = true;
            break;
          }
        }
        ink.push(dark);
      }
      const bands: [number, number][] = [];
      ink.forEach((d, y) => {
        if (!d) return;
        const last = bands[bands.length - 1];
        if (last && y - last[1] <= 1) last[1] = y;
        else bands.push([y, y]);
      });
      if (bands.length !== 3) return setCuts(null);
      const mid = (a: [number, number], b: [number, number]) => (a[1] + b[0]) / 2 / h;
      setCuts([mid(bands[0], bands[1]), mid(bands[1], bands[2])]);
      setSrc(url);
    };
    if (el.complete) find();
    el.addEventListener("load", find);
    return () => el.removeEventListener("load", find);
  }, []);

  const base = (
    <picture>
      {FRAMES.map(({ frame, media }) => (
        <source key={frame} media={media} srcSet={`/assets/archive/archive-letter-${letter}-${frame}.svg`} />
      ))}
      { }
      <img
        ref={img}
        src={`/assets/archive/archive-letter-${letter}-1440.svg`}
        alt=""
        className={`absolute inset-0 size-full object-contain ${cuts ? "opacity-0" : ""}`}
      />
    </picture>
  );

  if (!cuts || !src) return base;
  const [a, b] = cuts;
  const slice = "absolute inset-0 size-full object-contain transition-transform duration-[var(--duration-swap)] ease-appear";
  return (
    <>
      {base}
      {/* eslint-disable-next-line @next/next/no-img-element -- slices of the same SVG */}
      <img src={src} alt="" className={`${slice} group-hover:-translate-y-1.5`} style={{ clipPath: `inset(0 0 ${(1 - a) * 100}% 0)` }} />
      {/* eslint-disable-next-line @next/next/no-img-element -- slices of the same SVG */}
      <img src={src} alt="" className={slice} style={{ clipPath: `inset(${a * 100}% 0 ${(1 - b) * 100}% 0)` }} />
      {/* eslint-disable-next-line @next/next/no-img-element -- slices of the same SVG */}
      <img src={src} alt="" className={`${slice} group-hover:translate-y-1.5`} style={{ clipPath: `inset(${b * 100}% 0 0 0)` }} />
    </>
  );
};
