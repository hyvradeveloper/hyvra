// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "05 Latest"

import { ArrowLink } from "@/components/ui/arrow-link";
import { Label } from "@/components/ui/label";
import { latestData } from "@/data/mocks/latest";
import { fl } from "@/lib/breakpoints";

import { HelixMount } from "./helix-mount";
import { SpinIcon } from "./spin-icon";

/**
 * 05 Latest — «New this week»: the helix of 36 cards (WebGL) under the block
 * head, «Scroll to spin» and «6 new posts» at the foot. The block is the
 * frame's height (1216 / 1237 / 1132 / 890) and clips the column; its top
 * padding is half a block gap (Topics → Latest split 64 + 64 at 1440).
 */
/** 1440: the frame's 1216 + 40 — a card crawling low keeps clear of the
 *  «Next issue» strip (Diana; at rest the cards end 36 above it, moving they dipped to ~25). */
const LATEST_H = 1216 + 40;
export const Latest = () => {
  const { label, title, link, hint, count, cards, posts } = latestData;
  return (
    <section
      id="latest"
      aria-labelledby="latest-title"
      data-bleed
      className="relative overflow-hidden"
      style={{ height: fl(LATEST_H, 1237, 1132, 890) }}
    >
      <HelixMount cards={cards} />

      <div className="pointer-events-none relative mx-auto flex h-full max-w-ceiling flex-col px-page pb-section pt-[calc(var(--block-padding)/2)]">
        <div className="flex flex-col items-center text-center lg:flex-row lg:items-end lg:justify-between lg:text-left">
          <div>
            <Label as="p">{label}</Label>
            <h2 id="latest-title" className="mt-label font-sans text-h2 font-medium">
              {title}
            </h2>
          </div>
          <ArrowLink href={link.href} className="pointer-events-auto mt-4 lg:mt-0">
            {link.label}
          </ArrowLink>
        </div>

        {/* The posts as a real list — the helix is a picture of them. */}
        <ul className="sr-only">
          {posts.map((p) => (
            <li key={p.title}>
              <a href={p.href} className="pointer-events-auto">
                {p.title} — {p.label}
              </a>
            </li>
          ))}
        </ul>

        <div className="mt-auto flex items-center justify-between">
          <p className="flex items-center gap-2 font-mono text-label font-medium uppercase">
            <SpinIcon />
            {hint}
          </p>
          <Label as="p">{count}</Label>
        </div>
      </div>
    </section>
  );
};
