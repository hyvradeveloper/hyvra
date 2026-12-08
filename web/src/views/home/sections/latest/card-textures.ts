// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "05 Latest"

import { TOPIC_LABEL, TOPIC_TONE } from "@/components/ui/tag";
import type { CardFill, HelixCard } from "@/data/mocks/latest";
import type { Bp } from "@/lib/breakpoints";

/** Card geometry per frame (spec → Card kinds), design px. */
export interface CardLayout {
  /** Width of card k (1440 alternates 240 / 220 by slot). */
  width: (k: number) => number;
  height: number;
  tagPad: number;
  photo: number;
  labelPad: number;
  /** Where titles and the big letter start (20 / 16 / 12 / 12). */
  textX: number;
  titleWidth: (w: number) => number;
  titleSize: number;
  titleLine: number;
  bottomPad: number;
  letterSize: number;
  titles: boolean;
  /** 390: the label keeps its first word only («Type», «Gutter»). */
  shortLabels: boolean;
}

export const CARD_LAYOUT: Record<Bp, CardLayout> = {
  xl: {
    width: (k) => (k % 3 === 1 ? 220 : 240),
    height: 176,
    tagPad: 16,
    photo: 80,
    labelPad: 20,
    textX: 20,
    titleWidth: (w) => w - 40,
    titleSize: 28,
    titleLine: 31,
    bottomPad: 16,
    letterSize: 86,
    titles: true,
    shortLabels: false,
  },
  lg: {
    width: () => 200,
    height: 140,
    tagPad: 16,
    photo: 56,
    labelPad: 16,
    textX: 16,
    titleWidth: () => 168,
    titleSize: 22,
    titleLine: 26,
    bottomPad: 16,
    letterSize: 64,
    titles: true,
    shortLabels: false,
  },
  md: {
    width: () => 176,
    height: 128,
    tagPad: 12,
    photo: 50,
    labelPad: 12,
    textX: 12,
    titleWidth: () => 152,
    titleSize: 20,
    titleLine: 24,
    bottomPad: 12,
    letterSize: 56,
    titles: true,
    shortLabels: false,
  },
  base: {
    width: () => 130,
    height: 96,
    tagPad: 12,
    photo: 36,
    labelPad: 12,
    textX: 12,
    titleWidth: () => 0,
    titleSize: 22,
    titleLine: 25,
    bottomPad: 12,
    letterSize: 40,
    titles: false,
    shortLabels: true,
  },
};

/** Colours from the page's tokens, read once (the textures can't use CSS vars). */
const palette = () => {
  const s = getComputedStyle(document.documentElement);
  const v = (name: string) => s.getPropertyValue(name).trim();
  return {
    surface: v("--surface"),
    tomato: v("--tomato"),
    pink: v("--pink"),
    blue: v("--blue"),
    ink: v("--foreground"),
    paper: v("--background"),
  };
};

const fontFamily = (variable: string, fallback: string) => {
  const f = getComputedStyle(document.body).getPropertyValue(variable).trim();
  return f || fallback;
};

const TEXT_ON: Record<CardFill, "ink" | "paper"> = {
  surface: "ink",
  tomato: "ink",
  pink: "ink",
  blue: "paper",
  ink: "paper",
};

const wrap = (ctx: CanvasRenderingContext2D, text: string, width: number): string[] => {
  const words = text.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
};

/**
 * Draw one line the way CSS lays it out: the font's ascent + descent centred
 * in the line box (`top` = the line box's top, `line` = its height).
 */
const cssLine = (ctx: CanvasRenderingContext2D, text: string, x: number, top: number, line: number) => {
  ctx.textBaseline = "alphabetic";
  const m = ctx.measureText("Hg");
  const ascent = m.fontBoundingBoxAscent;
  const descent = m.fontBoundingBoxDescent;
  ctx.fillText(text, x, top + (line - (ascent + descent)) / 2 + ascent);
};

const roundRect = (ctx: CanvasRenderingContext2D, w: number, h: number, r: number) => {
  ctx.beginPath();
  ctx.moveTo(r, 0);
  ctx.arcTo(w, 0, w, h, r);
  ctx.arcTo(w, h, 0, h, r);
  ctx.arcTo(0, h, 0, 0, r);
  ctx.arcTo(0, 0, w, 0, r);
  ctx.closePath();
};

let placeholder: Promise<HTMLImageElement> | null = null;
const loadPlaceholder = () =>
  (placeholder ??= new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(img);
    img.src = "/assets/ui/placeholder-photo.png";
  }));

/**
 * Each card drawn to its own canvas at `scale` × its design size — the
 * poster the WebGL card wears (Animations → «текстура — постер карточки»).
 */
const loadImage = (src: string) =>
  new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });

export const drawCards = async (
  cards: HelixCard[],
  photos: (string | null)[],
  layout: CardLayout,
  scale: number,
): Promise<HTMLCanvasElement[]> => {
  await document.fonts.ready;
  const img = await loadPlaceholder();
  const c = palette();
  const sans = fontFamily("--font-schibsted", "sans-serif");
  const mono = fontFamily("--font-red-hat-mono", "monospace");
  const fillOf = (f: CardFill) => c[f === "surface" ? "surface" : f];
  const shots = await Promise.all(photos.map((src) => (src ? loadImage(src) : Promise.resolve(null))));

  return cards.map((card, k) => {
    const w = layout.width(k);
    const h = layout.height;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return canvas;
    ctx.scale(scale, scale);
    roundRect(ctx, w, h, 4);
    ctx.clip();

    const label = (text: string, x: number, y: number, color: string) => {
      ctx.font = `500 14px ${mono}`;
      ctx.letterSpacing = "0.56px";
      ctx.fillStyle = color;
      cssLine(ctx, text.toUpperCase(), x, y, 21);
    };

    const shot = shots[k];
    if (card.kind === "photo") {
      if (shot) {
        // The photo exactly as Figma crops and colours it for this card at this frame.
        ctx.drawImage(shot, 0, 0, w, h);
      } else {
        ctx.fillStyle = c.surface;
        ctx.fillRect(0, 0, w, h);
        const size = layout.photo;
        ctx.globalCompositeOperation = "multiply";
        if (img.naturalWidth) ctx.drawImage(img, (w - size) / 2, (h - size) / 2, size, size);
        ctx.globalCompositeOperation = "source-over";
      }
      const tone = TOPIC_TONE[card.topic];
      const text = TOPIC_LABEL[card.topic].toUpperCase();
      ctx.font = `500 14px ${mono}`;
      ctx.letterSpacing = "0.56px";
      // Keep longer product labels inside the smallest phone cards.
      const available = w - layout.tagPad * 2 - 16;
      const tagSize = Math.min(14, 14 * available / ctx.measureText(text).width);
      ctx.font = `500 ${tagSize}px ${mono}`;
      const tw = ctx.measureText(text).width + 16;
      ctx.fillStyle = c[tone];
      ctx.fillRect(layout.tagPad, layout.tagPad, tw, 29);
      ctx.fillStyle = tone === "blue" ? c.paper : c.ink;
      cssLine(ctx, text, layout.tagPad + 8, layout.tagPad + 4, 21);
      return canvas;
    }

    ctx.fillStyle = fillOf(card.fill);
    ctx.fillRect(0, 0, w, h);
    const ink = c[TEXT_ON[card.fill]];
    label(layout.shortLabels ? card.label.split(" ")[0] : card.label, layout.labelPad, layout.labelPad, ink);

    if (card.kind === "post") {
      if (!layout.titles) return canvas;
      ctx.font = `500 ${layout.titleSize}px ${sans}`;
      ctx.letterSpacing = `${-0.01 * layout.titleSize}px`;
      ctx.fillStyle = ink;

      const lines = wrap(ctx, card.title, layout.titleWidth(w));
      const top = h - layout.bottomPad - lines.length * layout.titleLine;
      lines.forEach((line, i) => cssLine(ctx, line, layout.textX, top + layout.titleLine * i, layout.titleLine));
      return canvas;
    }

    ctx.font = `600 ${layout.letterSize}px ${sans}`;
    ctx.letterSpacing = `${-0.05 * layout.letterSize}px`;
    ctx.fillStyle = ink;
    // H1 box (line = size) anchored to the bottom.
    cssLine(ctx, card.letter, layout.textX, h - layout.bottomPad - layout.letterSize, layout.letterSize);
    return canvas;
  });
};
