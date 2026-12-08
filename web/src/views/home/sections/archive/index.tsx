// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "07 Archive"

import { archiveData, type ArchiveIssue, type BandTone } from "@/data/mocks/archive";
import { ArrowLink } from "@/components/ui/arrow-link";
import { Label } from "@/components/ui/label";
import { ArtImage } from "@/components/ui/photo";
import { fl } from "@/lib/breakpoints";

import { LetterSlices } from "./letter-slices";
import { ArchiveRail } from "./rail";

const BAND: Record<BandTone, string> = { tomato: "bg-tomato", blue: "bg-blue", pink: "bg-pink" };


/**
 * Card height per frame, exactly as designed (473 / 394 / 424 / 360). It never
 * gives way to the screen: on a screen shorter than the frame the whole pinned
 * block scales down instead (rail.tsx), so the cards keep their proportions.
 */
const CARD_HEIGHT = fl(473, 394, 424, 360);

const IssueCard = ({ issue }: { issue: ArchiveIssue }) => (
  <a
    href={issue.href}
    data-cursor="Open →"
    data-archive-card
    className="focus-ring group relative flex shrink-0 snap-start scroll-ml-page flex-col rounded-[1rem] bg-background p-4 transition-transform duration-[var(--duration-swap)] ease-appear hover:scale-[1.02] w-[calc(var(--vw)-5.625rem)] md:w-[calc(var(--vw)-10.5rem)] lg:w-[calc(var(--col)*6+var(--gutter)*5)]"
    style={{ height: CARD_HEIGHT }}
  >
    {/* Title row — 56 tall, so the panels start at 72 like the frame. */}
    <div className="grid h-14 shrink-0 grid-cols-2 gap-x-2">
      <div>
        <p className="font-sans text-title-l font-medium whitespace-nowrap">{issue.number}</p>
        <Label className="mt-0.5 hidden text-muted md:block xl:hidden">{issue.date}</Label>
      </div>
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-sans text-title-l font-medium md:whitespace-nowrap">{issue.title}</h3>
        <Label className="hidden pt-[0.4375rem] text-right text-muted whitespace-nowrap xl:block">{issue.date}</Label>
      </div>
    </div>

    <Label as="p" className="archive-mobile-route hidden text-muted">{issue.date}</Label>
    <div className="grid min-h-0 flex-1 grid-cols-2 gap-x-2">
      {/* Letter panel: Surface r 12 + the sliced letter (contain — never stretched). */}
      <div className="relative overflow-hidden rounded-[0.75rem] bg-surface">
        <LetterSlices letter={issue.letter} />
      </div>

      {/* Cover: Line ground, two shifted bands (they move with the scroll). */}
      <div className="relative overflow-hidden rounded-[0.75rem] bg-line">
        {/* The cover photo per frame, from Figma (crop + colour); the bands lie over it. */}
        <ArtImage art={{ dir: "/assets/archive", name: `issue-${issue.number.replace(/\D/g, "")}`, frames: [390, 768, 1024, 1440] }} alt="" />
        <span
          aria-hidden
          data-band="a"
          className="absolute inset-x-0 bg-foreground"
          style={{ left: fl(24, 16, 16, 12), right: `calc(-1 * ${fl(24, 16, 16, 12)})`, bottom: fl(66, 61, 68, 54), height: fl(57, 37, 40, 33) }}
        />
        <span
          aria-hidden
          data-band="b"
          className={`absolute ${BAND[issue.band]}`}
          style={{ left: `calc(-1 * ${fl(16, 12, 12, 10)})`, right: fl(16, 12, 12, 10), bottom: fl(38, 37, 40, 32), height: fl(38, 24, 27, 22) }}
        />

      </div>
    </div>
  </a>
);

/**
 * 07 Archive — three past issues on a Surface ground.
 * 1440 / 1024: one screen tall, pinned; the vertical scroll moves the cards
 * left (pin length = rail width − screen width) and shifts the cover bands
 * ±24. 768 / 390: a swipe row with snap, the next card peeking.
 */
export const Archive = () => {
  const { label, title, link, issues } = archiveData;
  return (
    <section id="archive" aria-labelledby="archive-title" data-bleed className="relative bg-surface">
      <ArchiveRail>
        <div className="mx-auto flex w-full max-w-ceiling flex-col items-center px-page text-center lg:flex-row lg:items-end lg:justify-between lg:text-left">
          <div>
            <Label as="p">{label}</Label>
            <h2 id="archive-title" className="mt-label font-sans text-h2 font-medium">
              {title}
            </h2>
          </div>
          <ArrowLink href={link.href} className="mt-4 lg:mt-0">
            {link.label}
          </ArrowLink>
        </div>

        <div data-archive-viewport className="mt-stack w-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] split:snap-none split:overflow-visible">
          <div data-archive-track className="flex w-max gap-gutter px-[calc(var(--edge)+var(--page-margin))] will-change-transform">
            {issues.map((issue) => (
              <IssueCard key={issue.number} issue={issue} />
            ))}
          </div>
        </div>
      </ArchiveRail>
    </section>
  );
};
