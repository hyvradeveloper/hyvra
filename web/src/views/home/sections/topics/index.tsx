// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "04 Topics"

import { RevealGroup, RevealItem } from "@/components/common/reveal";
import { Label } from "@/components/ui/label";
import { TOPIC_TONE } from "@/components/ui/tag";
import { topicsData } from "@/data/mocks/topics";

const DOT = { tomato: "bg-tomato", pink: "bg-pink", blue: "bg-blue" } as const;
/**
 * Hover fill = the topic's dot colour (Diana, 2026-11-16). On Tomato and Riso
 * Blue the text and dot turn Paper (Diana: white on coral); on Pink they stay
 * Ink, the dot turning Ink so it stays visible.
 */
const HOVER = {
  tomato: "hover:bg-tomato hover:text-inverse active:bg-tomato active:text-inverse",
  pink: "hover:bg-pink active:bg-pink",
  blue: "hover:bg-blue hover:text-inverse active:bg-blue active:text-inverse",
} as const;

/** R 100 at 1440 / 1024 / 768, 60 at 390. */
const R = "var(--topic-r)";

/**
 * 04 Topics — six topic cells, each with its own corner shape (same at every
 * frame): 3 × 2 at 1440 (200 tall) and 1024 (160), 2 × 3 at 768 (160) and 390
 * (175 × 120). The first columns are a gutter wider than the last, as drawn.
 * Strokes are 1 px Ink and shared: each cell box is 1 px wider and taller
 * than its track and runs into the next, so two borders land on one line and
 * the pitch stays 200 / 160 / 120. Hover (mouse): the cell fills with its dot's colour (0.3 s), the dot 10 → 14; text and dot Paper on Tomato and Blue, Ink on Pink.
 * Entrance: opacity + scale 0.98 → 1, 60 ms apart. Bottom padding is half a
 * block gap (the other half opens Latest).
 */
export const Topics = () => {
  const { label, title, text, cells } = topicsData;
  return (
    <section
      id="topics"
      aria-labelledby="topics-title"
      className="px-page pb-[calc(var(--block-padding)/2)] pt-section [--topic-r:60px] md:[--topic-r:6.25rem]"
    >
      <div className="flex flex-col items-center text-center lg:flex-row lg:items-end lg:text-left">
        <div className="lg:w-[calc(var(--col)*8+var(--gutter)*8)]">
          <Label as="p">{label}</Label>
          {/* Figma 1024: 27 under the label here (24 elsewhere) — matched as drawn. */}
          <h2 id="topics-title" className="mt-label font-sans text-h2 font-medium lg:max-xl:mt-[1.6875rem]">
            {title}
          </h2>
        </div>
        <p className="mt-text font-sans text-body-m max-md:max-w-[21.875rem] lg:mt-0 lg:w-[calc(var(--col)*4+var(--gutter)*3)]">
          {text}
        </p>
      </div>

      <RevealGroup
        as="ul"
        className="mt-stack grid grid-cols-2 md:grid-cols-[calc(50%+var(--gutter)/2)_1fr] lg:grid-cols-[calc((100%-2*var(--gutter))/3+var(--gutter))_calc((100%-2*var(--gutter))/3+var(--gutter))_1fr]"
      >
        {cells.map((cell, i) => {
          const [tl, tr, br, bl] = cell.corners;
          return (
            <RevealItem as="li" key={cell.topic} delay={i * 60} y={0} scale={0.98} duration={500} className="-mb-px -mr-px">
              <a
                href={i === 3 || i === 5 ? "/dashboard/#rewards" : "/dashboard/#technology"}
                className={`group relative flex h-[7.5625rem] outline-none flex-col items-center justify-center gap-1 border border-foreground transition-colors duration-[var(--duration-swap)] ease-appear ${HOVER[TOPIC_TONE[cell.topic]]} md:h-[10.0625rem] md:gap-3 xl:h-[12.5625rem]`}
                style={{
                  borderTopLeftRadius: tl ? R : 0,
                  borderTopRightRadius: tr ? R : 0,
                  borderBottomRightRadius: br ? R : 0,
                  borderBottomLeftRadius: bl ? R : 0,
                }}
              >
                {/* Keyboard focus: a plain r 8 rectangle 4 outside the cell, not following its shape (States). */}
                <span aria-hidden className="pointer-events-none absolute -inset-1 rounded-[0.5rem] border-2 border-focus-ring opacity-0 group-focus-visible:opacity-100" />
                <span className="font-sans text-h3 font-medium">{cell.name}</span>
                <span className="flex items-center gap-2 font-mono text-label font-medium uppercase">
                  <span
                    aria-hidden
                    className={`size-[0.625rem] rounded-pill transition-[transform,background-color] duration-[var(--duration-swap)] ease-appear group-hover:scale-[1.4] group-active:scale-100 ${DOT[TOPIC_TONE[cell.topic]]} ${TOPIC_TONE[cell.topic] === "pink" ? "group-hover:bg-foreground" : "group-hover:bg-inverse"}`}
                  />
                  {cell.posts}
                </span>
              </a>
            </RevealItem>
          );
        })}
      </RevealGroup>
    </section>
  );
};
