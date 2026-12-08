// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "02 Stories"

import { RevealClip, RevealGroup, RevealItem, RevealRule } from "@/components/common/reveal";
import { Label } from "@/components/ui/label";
import { Photo } from "@/components/ui/photo";
import { Tag, TOPIC_TONE } from "@/components/ui/tag";
import { storiesData, type Story } from "@/data/mocks/stories";
import { fl } from "@/lib/breakpoints";

import { Parallax } from "./parallax";

const STAGGER = 80;
/** Three of twelve columns (the rows' left part, up to the divider). */
const THREE_OF_TWELVE = "calc((100% - 11 * var(--gutter)) / 4 + 2 * var(--gutter))";

const topicName = (topic: Story["topic"]) => ({
  people: "Passkeys",
  places: "Virtual card",
  food: "Smart account",
  music: "Cashback",
  objects: "Auto-reload",
  style: "HyperCore",
})[topic];

/** The «+» under the feature (1440 / 1024): two 24 × 2 Ink bars. */
const Plus = () => (
  <span aria-hidden className="relative hidden size-6 lg:block">
    <span className="absolute inset-x-0 top-[0.6875rem] h-0.5 bg-foreground" />
    <span className="absolute inset-y-0 left-[0.6875rem] w-0.5 bg-foreground" />
  </span>
);

const Feature = ({ story }: { story: Story }) => (
  <RevealGroup as="article" id={story.id} className="group/feature relative" aria-labelledby={`${story.id}-title`}>
    {/* Padding counts from the rule above (Figma: rule top + 32 / 40). */}
    <div className="flex flex-col gap-6 pb-8 pt-[1.9375rem] lg:flex-row-reverse lg:gap-gutter lg:pb-10 lg:pt-[2.4375rem]">
      {/* Photo: cols 6–12 on 1440 / 1024 (440 / 400 tall), full width first below (440 / 240). */}
      <RevealClip
        className="relative shrink-0 overflow-hidden lg:w-[calc(var(--col)*7+var(--gutter)*6)]"
        duration={900}
      >
        <a href={story.href} data-cursor="Read →" tabIndex={-1} aria-hidden className="block">
          <div style={{ height: fl(440, 400, 440, 240) }} className="relative overflow-hidden">
            <Parallax className="absolute inset-0 will-change-transform">
              <Photo art={{ dir: "/assets/stories", name: "feature-text-free", frames: [390, 768, 1024, 1440] }} alt={story.photoAlt} className="size-full" iconClassName="size-24 xl:size-40" />
            </Parallax>
          </div>
        </a>
      </RevealClip>

      <div className="flex flex-1 flex-col">
        {/* 21 tall as in the frame: the 25 px tag hangs 2 px over the line. */}
        <RevealItem delay={0} className="flex h-[1.3125rem] items-center gap-3">
          <Label>
            {story.number} · {story.time}
          </Label>
          <Tag tone={TOPIC_TONE[story.topic]}>{topicName(story.topic)}</Tag>
        </RevealItem>
        <RevealItem delay={STAGGER} className="mt-4 md:mt-5 lg:mt-6">
          <h3 id={`${story.id}-title`} className="font-sans text-h2 font-medium lg:max-w-[calc(var(--col)*5+var(--gutter)*4)]">
            <a href={story.href} className="focus-ring rounded-[0.125rem]">
              {story.titleLines ? (
                <>
                  {story.titleLines[0]} <br className="hidden lg:inline" />
                  {story.titleLines[1]}
                </>
              ) : (
                story.title
              )}
            </a>
          </h3>
        </RevealItem>
        <RevealItem delay={STAGGER * 2} className="mt-text">
          <p className="font-sans text-body-m md:max-w-[calc((100%-11*var(--gutter))/12*9+8*var(--gutter))] lg:max-w-[calc(var(--col)*4+var(--gutter)*3)]">
            {story.dek}
          </p>
        </RevealItem>
        <RevealItem delay={STAGGER * 3} className="mt-4 flex flex-col gap-6 lg:mt-auto">
          <Plus />
          <p className="font-sans text-body-s text-muted">{story.credit}</p>
        </RevealItem>
      </div>
    </div>
    <RevealRule delay={300} />
  </RevealGroup>
);

const Row = ({ story, index }: { story: Story; index: number }) => (
  <RevealGroup as="article" id={story.id} aria-labelledby={`${story.id}-title`} className="group relative">
    <a href={story.href} data-cursor="Read →" className="absolute inset-0 z-10 focus-ring" aria-label={story.title} />
    <div className="relative grid md:grid-cols-[var(--rows-left)_1fr] [--rows-left:calc((100%-11*var(--gutter))/4+2*var(--gutter))]" style={{ ["--rows-left" as string]: THREE_OF_TWELVE }}>
      {/* Left: thumb + number / time (390: one line, number right). */}
      <RevealItem
        delay={0}
        className="flex justify-between pt-[1.9375rem] md:flex-col md:justify-start md:gap-3 md:border-r md:border-foreground md:pb-8 lg:w-[calc(var(--col)*2+var(--gutter))] lg:flex-row lg:justify-between lg:border-r-0"
      >
        <div className="relative size-24 shrink-0 overflow-hidden lg:size-[3.75rem] xl:size-24">
          <Photo
            art={{ dir: "/assets/stories", name: `row-${story.number}`, frames: [390, 768, 1024, 1440] }}
            alt={story.photoAlt}
            className="size-full transition-transform duration-[var(--duration-swap)] ease-appear group-hover:scale-[1.04]"
            iconClassName="size-24 max-w-none xl:size-12"
          />
        </div>
        <p className="text-right font-sans text-title-l font-medium md:text-left lg:text-right">
          {story.number}
          <br />
          <span className="text-muted">{story.time}</span>
        </p>
      </RevealItem>

      {/* Right: title (+ tag) and dek (+ credit). 1440 / 1024 side by side, below stacked. */}
      <div className="flex flex-col pb-8 pt-6 md:pl-gutter md:pt-[1.9375rem] lg:grid lg:grid-cols-[calc(var(--col)*5+var(--gutter)*4)_1fr] lg:gap-x-gutter">
        <RevealItem delay={STAGGER} className="flex flex-col justify-between lg:row-span-2">
          <h3 id={`${story.id}-title`} className="relative font-sans text-h3 font-medium lg:max-w-[calc(var(--col)*4+var(--gutter)*3)]">
            <span className="bg-[linear-gradient(currentColor,currentColor)] bg-[length:0%_2px] bg-left-bottom bg-no-repeat transition-[background-size] duration-[var(--duration-swap)] ease-appear group-hover:bg-[length:100%_2px]">
              {story.title}
            </span>
          </h3>
          <span className="hidden self-start lg:block">
            <Tag tone={TOPIC_TONE[story.topic]}>{topicName(story.topic)}</Tag>
          </span>
        </RevealItem>
        <RevealItem delay={STAGGER * 2} className="mt-text flex flex-col justify-between lg:mt-0 lg:min-h-[var(--row-h)]" style={{ ["--row-h" as string]: fl(176, 141, 0, 0) }}>
          <p className="font-sans text-body-m">{story.dek}</p>
          <p className="mt-4 font-sans text-body-s text-muted lg:mt-0">{story.credit}</p>
        </RevealItem>
        <RevealItem delay={STAGGER * 3} className="mt-4 flex lg:hidden">
          <Tag tone={TOPIC_TONE[story.topic]}>{topicName(story.topic)}</Tag>
        </RevealItem>
      </div>

      {/* 1440 / 1024: the divider sits at the end of col 3, the left part's edge. */}
      <span aria-hidden className="absolute inset-y-0 hidden w-px bg-foreground lg:block" style={{ left: `calc(${THREE_OF_TWELVE} - 0.5px)` }} />
    </div>
    <RevealRule delay={index * 80} />
  </RevealGroup>
);

/**
 * 02 Stories — the editor's line and the issue's numbers, the feature story
 * with its big photo, then rows 02 and 03 (thumb, number, minutes, title, dek,
 * credits, tag) between Ink rules, a vertical divider after col 3.
 *
 * Motion: the photo opens from the bottom (0.9 s) with a 0.9 parallax inside
 * (mouse, 1440 layout); the rules draw left → right (0.6 s); the rows' text rises
 * 80 ms apart. Row hover (mouse): the photo ×1.04, the title underlined, the
 * «Read →» cursor.
 */
export const Stories = () => {
  const { label, title, quote, byline, stats, feature, rows } = storiesData;
  return (
    <section id="stories" aria-labelledby="stories-title" className="px-page py-section">
      <RevealGroup className="flex flex-col items-center text-center lg:items-stretch lg:text-left">
        <RevealItem>
          <Label as="p">{label}</Label>
        </RevealItem>
        <RevealItem delay={STAGGER}>
          <h2 id="stories-title" className="mt-label font-sans text-h2 font-medium">
            {title}
          </h2>
        </RevealItem>
        <RevealItem delay={STAGGER * 2} className="mt-text">
          <p className="font-sans text-title-l font-medium max-md:max-w-[20.625rem] lg:max-w-[calc(var(--col)*6+var(--gutter)*5)] xl:max-w-[calc(var(--col)*7+var(--gutter)*6)]">
            {quote}
          </p>
        </RevealItem>
        <RevealItem delay={STAGGER * 3} className="mt-3 flex flex-col items-center gap-4 lg:flex-row lg:items-baseline lg:justify-between">
          <p className="font-sans text-body-s text-muted">{byline}</p>
          <Label as="p">
            {stats}
          </Label>
        </RevealItem>
      </RevealGroup>

      <RevealGroup className="mt-stack">
        <RevealRule />
      </RevealGroup>
      <Feature story={feature} />
      {rows.map((row, i) => (
        <Row key={row.id} story={row} index={i} />
      ))}
    </section>
  );
};
