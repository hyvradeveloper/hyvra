"use client";

// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "08 Footer"

import { UnderLine } from "@/components/ui/arrow-link";
import { useScroll } from "@/hooks/smooth-scroll/use-scroll";
import { useMotionOff } from "@/hooks/use-motion-off";
import { easeOut } from "@/hooks/use-reveal";

/** «Back to top ↑» — a smooth 1.2 s scroll to the start (instant when motion is off). */
export const BackToTop = ({ label, className = "" }: { label: string; className?: string }) => {
  const lenis = useScroll((s) => s.lenis);
  const motionOff = useMotionOff();

  const onClick = () => {
    if (lenis) lenis.scrollTo(0, { duration: 1.2, easing: easeOut, immediate: motionOff });
    else window.scrollTo({ top: 0, behavior: motionOff ? "auto" : "smooth" });
  };

  return (
    <button
      type="button"
      onClick={onClick}
      className={`focus-ring group relative rounded-[0.125rem] font-mono text-label font-medium uppercase active:text-muted ${className}`}
    >
      {label}
      <UnderLine className="-bottom-px h-px" />
    </button>
  );
};
