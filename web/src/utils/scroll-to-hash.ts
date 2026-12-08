// 📖 Docs: obsidian/frontend/shell.md → "In-page links"

import { useScroll } from "@/hooks/smooth-scroll/use-scroll";
import { easeOut } from "@/hooks/use-reveal";

/** The same glide as «Back to top»: 1.2 s, the site's ease-out. */
const DURATION = 1.2;

/**
 * Smooth-scroll to an in-page anchor (`#stories`, `#top`) and put it in the
 * address. Going down the header slides away, so the target lands at the top;
 * going up the header comes back, so the target lands under it rather than
 * behind it. Returns false when there is no such element (the caller lets the
 * browser have the click).
 */
export const scrollToHash = (href: string, immediate = false): boolean => {
  const id = decodeURIComponent(href.replace(/^#/, ""));
  const el = id ? document.getElementById(id) : null;
  if (!el) return false;

  const y = el.getBoundingClientRect().top + window.scrollY;
  const header = document.querySelector<HTMLElement>("[data-site-header]")?.offsetHeight ?? 0;
  const offset = y < window.scrollY ? -header : 0;
  const lenis = useScroll.getState().lenis;
  if (lenis) lenis.scrollTo(el, { offset, duration: DURATION, easing: easeOut, immediate });
  else window.scrollTo({ top: Math.max(0, y + offset), behavior: immediate ? "auto" : "smooth" });

  if (location.hash !== `#${id}`) history.pushState(null, "", `#${id}`);
  return true;
};
