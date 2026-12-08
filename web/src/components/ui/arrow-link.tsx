// 📖 Docs: obsidian/frontend/components/common.md → "Gutter UI"

import type { ReactNode } from "react";

/**
 * Link · accent (UI kit 9599:7838): Title L + «→», a 4 px line 12 below.
 * Hover (States 9637:7805, mouse only): the line slides off to the right
 * (scaleX 1→0 from the right, 0.4 s), 0.1 s after it a new one slides in from
 * the left (0.4 s); the arrow moves 4 px. Active: the line turns Tomato.
 */
export const ArrowLink = ({
  href,
  children,
  arrow = true,
  className = "",
}: {
  href: string;
  children: ReactNode;
  /** The trailing arrow. Schibsted's «→» isn't in Google's Latin subset, so it is drawn. */
  arrow?: boolean;
  className?: string;
}) => (
  <a href={href} className={`focus-ring group inline-flex flex-col items-start gap-3 rounded-[0.125rem] ${className}`}>
    <span className="font-sans text-title-l font-medium whitespace-nowrap">
      {children}
      {arrow && (
        <>
          {" "}
          <span
            aria-hidden
            className="inline-block transition-transform duration-[var(--duration-line)] ease-appear group-hover:translate-x-1"
          >
            <ArrowGlyph />
          </span>
        </>
      )}
    </span>
    <HoverLines className="h-1" />
  </a>
);

/** «→» as Schibsted Grotesk Medium draws it, sized in em with the text. */
export const ArrowGlyph = () => (
  <svg viewBox="0 0 18 16" fill="none" className="inline-block h-[0.6em] w-[0.68em] align-[0.02em]">
    <path d="M1 8h15M9.5 1.5 16 8l-6.5 6.5" stroke="currentColor" strokeWidth="2" />
  </svg>
);

/** The out-right / in-left line pair, shared by the accent link. */
export const HoverLines = ({ className = "" }: { className?: string }) => (
  <span aria-hidden className={`relative block w-full overflow-hidden ${className}`}>
    <span className="absolute inset-0 origin-right bg-current transition-transform duration-[var(--duration-line)] ease-appear group-hover:scale-x-0 group-active:bg-tomato" />
    <span className="absolute inset-0 origin-left scale-x-0 bg-current transition-transform duration-0 ease-appear group-hover:scale-x-100 group-hover:delay-[var(--delay-line)] group-hover:duration-[var(--duration-line)] group-active:bg-tomato" />
  </span>
);

/**
 * A thin line drawn left → right under a text link on hover (header items
 * 2 px, footer links 1 px); `current` keeps it drawn (the open section).
 */
export const UnderLine = ({ current = false, className = "" }: { current?: boolean; className?: string }) => (
  <span
    aria-hidden
    className={`pointer-events-none absolute inset-x-0 origin-left bg-current transition-transform duration-[var(--duration-swap)] ease-appear group-hover:scale-x-100 ${current ? "scale-x-100" : "scale-x-0"} ${className}`}
  />
);
