// 📖 Docs: obsidian/frontend/design-system.md → "Gutter: ranges & scaling"

/**
 * Layouts, as on Kelder and Fieldmark (ADR-0036): each frame from its own width
 * down to the next — base = 390 (≤560), md = 768 (561–768), lg = 1024
 * (769–1024), xl = 1440 (1025 up, held past 1920). Everything scales with the
 * width (the root font-size in globals.css).
 */
export type Bp = "base" | "md" | "lg" | "xl";
export const BPS: readonly Bp[] = ["base", "md", "lg", "xl"];
export type PerBp<T> = Record<Bp, T>;

/** Range starts in px — the same as `--breakpoint-*` in globals.css. */
export const BP_MIN: PerBp<number> = { base: 0, md: 561, lg: 769, xl: 1025 };

/** The frame width each range scales from. */
export const FRAME: PerBp<number> = { base: 390, md: 768, lg: 1024, xl: 1440 };

/** `<source media>` / `sizes` conditions: the width is in this range or a smaller one. */
export const UP_TO: Record<Exclude<Bp, "xl">, string> = {
  base: "(max-width: 560px)",
  md: "(max-width: 768px)",
  lg: "(max-width: 1024px)",
};

/**
 * 769–1024 and taller than wide (iPad portrait, 820 × 1180): the page keeps
 * the 1024 frame's sizes, but the one-screen blocks take the 768 frame's
 * arrangement — the hero stacks, Archive and the footer run their natural
 * height (Diana). CSS twin: the `split:` variant in globals.css.
 */
export const STACKED_TABLET = "(min-width: 769px) and (max-width: 1024px) and (orientation: portrait)";
/** Where the one-screen blocks split / pin: 1440, and 1024 unless portrait. */
export const SPLIT = "(min-width: 1025px), (min-width: 769px) and (orientation: landscape)";

/** Grid columns per range (handoff → Сетки). */
export const COLS: PerBp<number> = { base: 4, md: 8, lg: 12, xl: 12 };

/**
 * A length per frame: the exact Figma value at each frame, scaled with the page
 * between frames. Arguments in design px, largest frame first. Inline `style`.
 */
export const fl = (xl: number, lg: number, md: number, base: number): string =>
  `calc(${base} * var(--raw-w390) + ${md} * var(--raw-w768) + ${lg} * var(--raw-w1024) + ${xl} * var(--raw-w1440))`;

/** A design px value as rem (Figma px / 16) — scales with the page. */
export const rem = (px: number): string => `${px / 16}rem`;

/** n columns with the gutters between them. */
export const cols = (n: number): string => `calc(var(--col) * ${n} + var(--gutter) * ${n - 1})`;

/** n modules (column + gutter) — an offset of n columns. */
export const modules = (n: number): string => `calc(var(--module) * ${n})`;

/** CSS px per design px right now (the root font-size / 16). Client only. */
export const rootScale = (): number =>
  typeof document === "undefined" ? 1 : parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;

/** The range a width falls in. */
export const bpOf = (width: number): Bp =>
  width >= BP_MIN.xl ? "xl" : width >= BP_MIN.lg ? "lg" : width >= BP_MIN.md ? "md" : "base";

/** Mouse with hover — the condition hovers and cursor effects use (never the width). */
export const FINE_POINTER = "(hover: hover) and (pointer: fine)";

/** True on a device with a mouse. Client only. */
export const hasFinePointer = (): boolean =>
  typeof window !== "undefined" && window.matchMedia(FINE_POINTER).matches;


/**
 * Sets `--vw` (the layout viewport — clientWidth, so a classic scrollbar never
 * overflows the page — capped at the 1920 ceiling) and `--vw-full` on <html>.
 * Inlined in the layout before first paint; a ResizeObserver keeps it current.
 * Writes only when the width changes: the root font-size reads --vw, so a
 * same-value write on every page-height change would restyle the whole page.
 */
export const VIEWPORT_WIDTH_SCRIPT =
  "(function(){var d=document.documentElement,l=-1;function s(){var w=d.clientWidth;if(w<200)w=Math.max(innerWidth,320);if(w===l)return;l=w;d.style.setProperty('--vw',Math.min(w,1920)+'px');d.style.setProperty('--vwn',Math.min(w,1920));d.style.setProperty('--vw-full',w+'px')}s();addEventListener('resize',s);new ResizeObserver(s).observe(d)})()";

/**
 * A reload starts at the top (after the preloader the first screen shows, not
 * a remembered scroll position). A `#section` link still lands on its section.
 */
export const SCROLL_TOP_SCRIPT =
  "(function(){try{history.scrollRestoration='manual'}catch(e){}if(!location.hash)window.scrollTo(0,0)})()";
