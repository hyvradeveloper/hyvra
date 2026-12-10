// 📖 Docs: obsidian/frontend/sections/gutter-home.md → "08 Footer"

import { RevealGroup, RevealItem } from "@/components/common/reveal";
import { UnderLine } from "@/components/ui/arrow-link";
import { Photo, type Frame } from "@/components/ui/photo";
import { footerData } from "@/data/mocks/footer";
import { tokenFacts } from "@/lib/token";

import { BackToTop } from "./back-to-top";
import { SocialButtons } from "@/components/ui/social-buttons";

const STAGGER = 60;
/** Which frames show each tile (6 / 6 / 4 / 2) — the Figma exports that exist. */
const TILE_FRAMES: (Frame[] | undefined)[] = [[390, 768, 1024, 1440], undefined, [768, 1024, 1440], [768, 1024, 1440], [1024, 1440], [1024, 1440]];
/** A group: caption over contents (12 apart); 1440 — side by side on two 210 columns. */
const GROUP = "flex flex-col gap-3 xl:col-span-2 xl:grid xl:grid-cols-2 xl:gap-x-gutter xl:gap-y-0";

const TextLink = ({ href, children }: { href: string; children: string }) => (
  <a href={href} className="focus-ring group relative rounded-[0.125rem] active:text-muted">
    {children}
    <UnderLine className="-bottom-px h-px" />
  </a>
);

// Link lists step 24 px (owner, 2026-11-24): at 19.7 px the tap targets'
// 24 px circles overlapped (Lighthouse target-size, A11y 96).
const LinkList = ({ links }: { links: { label: string; href: string }[] }) => (
  <ul className="leading-[24px]">
    {links.map((l) => (
      <li key={l.label}>
        <TextLink href={l.href}>{l.label}</TextLink>
      </li>
    ))}
  </ul>
);

/**
 * 08 Footer (Figma 9506:7567 · 9602:8503 · 9604:8125 · 9605:8140). All text
 * is Label; captions Muted. Three groups — Menu, Newsletter, Contact — with
 * the caption over its contents (1440: caption and contents side by side on
 * the six 210 columns). The bottom row sits on the same columns; under it the
 * social tiles: 6 / 6 / 4 / 2. 1440 and 1024: one screen tall (the space
 * between the groups and the bottom row grows); 768 / 390 and a portrait
 * 1024 (iPad 820 × 1180, `split:` off): by content.
 */
export const Footer = () => {
  const { menu, newsletter, contact, copyright, privacy, backToTop, issueTile, tiles } = footerData;
  const token = tokenFacts();

  return (
    <footer className="hyvra-landing-footer bg-background">
      {/* 1440 / 1024: one screen. In a shorter window only the empty gap above
          the bottom row gives way — every element keeps its design size (ADR-0037). */}
      <RevealGroup className="mx-auto flex max-w-ceiling flex-col px-page pb-footer-bottom pt-footer-top font-mono text-label font-medium uppercase split:min-h-frame">
        {/* Groups. 390: Menu | Contact, Newsletter below. 768: Menu | Contact | Newsletter (2 cols).
            1024: thirds. 1440: caption | contents on the 6 × 210 grid. */}
        <div className="grid grid-cols-2 gap-x-gutter gap-y-10 md:grid-cols-4 lg:grid-cols-3 xl:grid-cols-6">
          <RevealItem delay={0} className={`${GROUP} xl:col-start-1`}>
            <h2 className="text-muted">{menu.caption}</h2>
            <nav aria-label="Footer">
              <LinkList links={menu.links} />
            </nav>
          </RevealItem>
          <RevealItem
            delay={STAGGER}
            className={`${GROUP} col-span-2 row-start-2 md:col-start-3 md:row-start-1 lg:col-span-1 lg:col-start-2 xl:col-start-3`}
          >
            <h2 id="newsletter" className="scroll-mt-header text-muted">{newsletter.caption}</h2>
            <div className="flex flex-col gap-6 lg:max-w-[14.4375rem] xl:max-w-none">
              <p className="lg:max-w-[14.4375rem] xl:max-w-none">{newsletter.text}</p>
              <TextLink href="/dashboard/">Open dashboard</TextLink>
            </div>
          </RevealItem>
          <RevealItem
            delay={STAGGER * 2}
            className={`${GROUP} col-start-2 row-start-1 lg:col-start-3 xl:col-start-5`}
          >
            <h2 className="text-muted">{contact.caption}</h2>
            <SocialButtons />
          </RevealItem>
        </div>

        {/* The space between the groups and the bottom row: 80 / 96 / grows. */}
        <div aria-hidden className="h-20 shrink-0 md:h-24 lg:h-auto lg:min-h-24 lg:flex-1" />

        {/* Bottom row, on the same columns. */}
        <RevealItem
          delay={STAGGER * 3}
          className="grid grid-cols-2 gap-x-gutter gap-y-6 md:grid-cols-4 lg:grid-cols-3 xl:grid-cols-6"
        >
          <p className="text-muted md:col-span-2 lg:col-span-1 xl:col-span-2">
            {copyright[0]}
            <br />
            {copyright[1]}
          </p>
          <p className="md:col-span-2 lg:col-span-1 xl:col-span-2">
            <TextLink href={privacy.href}>{privacy.label}</TextLink>
            <br />
            {/* DB-IP Lite is CC BY 4.0: the API geolocates card orders with it (F12), so the site credits it. */}
            <span className="text-muted">
              <TextLink href="https://db-ip.com">IP Geolocation by DB-IP</TextLink>
            </span>
          </p>
          {/* The token address, only once the team has set it (src/data/token.ts); nothing before. */}
          {token && (
            <p className="col-span-2 break-all normal-case md:col-span-4 lg:col-span-3 xl:col-span-6">
              <TextLink href={token.href}>{token.address}</TextLink>
            </p>
          )}
          <div className="col-span-2 grid grid-cols-2 items-start gap-x-gutter md:col-span-4 md:flex md:justify-between lg:col-span-1 xl:col-span-2">
            <BackToTop label={backToTop} className="justify-self-start whitespace-nowrap" />
          </div>
        </RevealItem>

        {/* Social tiles: 2 / 4 / 6 / 6. The second is the issue tile. */}
        {/* 48 under the bottom row; 390: 27, as Figma places the tiles (583). */}
        <ul className="mt-[1.6875rem] grid grid-cols-2 gap-gutter md:mt-12 md:grid-cols-4 lg:grid-cols-6">
          {tiles.map((tile, i) => (
            <RevealItem
              as="li"
              key={i}
              delay={STAGGER * (4 + i)}
              y={24}
              className={`aspect-square ${i >= 2 ? "max-md:hidden" : ""} ${i >= 4 ? "md:max-lg:hidden" : ""}`}
            >
              {tile === "issue" ? (
                <a
                  href="/dashboard/"
                  className="focus-ring relative block size-full overflow-hidden bg-pink normal-case text-foreground"
                >
                  {/* The name is the visible text with its context in front (no aria-label: it hid the "14" it shows — label-content-name-mismatch). */}
                  <span className="sr-only">Hyvra Neobank dashboard </span>
                  <span className="absolute left-3 top-3 font-sans text-h1 font-semibold xl:left-2 xl:-top-[0.1875rem] xl:text-display">
                    {issueTile.number}
                  </span>
                  <span className="absolute bottom-3 left-3 hidden bg-foreground px-2 py-1 font-mono text-label font-medium uppercase text-inverse xl:block">
                    {issueTile.handle}
                  </span>
                </a>
              ) : (
                <a href="/dashboard/" aria-label="Open Hyvra dashboard" className="focus-ring block size-full">
                  <Photo className="size-full" icon={96} art={{ dir: "/assets/footer", name: `tile-${i + 1}`, frames: TILE_FRAMES[i] ?? [1440] }} />
                </a>
              )}
            </RevealItem>
          ))}
        </ul>
      </RevealGroup>
    </footer>
  );
};
