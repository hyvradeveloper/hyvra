// 📖 Docs: obsidian/frontend/components/common.md → "Gutter UI"

export type Topic = "people" | "places" | "food" | "music" | "objects" | "style";
export type TagTone = "tomato" | "pink" | "blue" | "outline";

/** Labels shared by the DOM and the WebGL card textures. */
export const TOPIC_LABEL: Record<Topic, string> = {
  people: "Passkeys",
  places: "Virtual card",
  food: "Escrow",
  music: "Cashback",
  objects: "Auto-reload",
  style: "HyperCore",
};

/** Topic colours (handoff → Цвета): Places, Objects, Food Tomato; People, Style Pink; Music Blue.
 * Text: Ink on Pink, Paper on Tomato and Blue. */
export const TOPIC_TONE: Record<Topic, Exclude<TagTone, "outline">> = {
  places: "tomato",
  objects: "tomato",
  food: "tomato",
  people: "pink",
  style: "pink",
  music: "blue",
};

const TONE: Record<TagTone, string> = {
  // White on coral wherever it appears (Diana, 2026-11-16).
  tomato: "bg-tomato text-foreground", // Ink on Tomato (owner, 2026-11-24): white read 3.1:1
  pink: "bg-pink text-foreground",
  blue: "bg-blue text-inverse",
  outline: "border border-foreground text-foreground",
};

/** Tag · topic (UI kit 9599:7850): Label caps, padding 2 / 8, radius 2. */
export const Tag = ({
  children,
  tone,
  className = "",
}: {
  children: string;
  tone: TagTone;
  className?: string;
}) => (
  <span
    className={`inline-block rounded-[0.125rem] px-2 py-0.5 font-mono text-label font-medium uppercase whitespace-nowrap ${TONE[tone]} ${className}`}
  >
    {children}
  </span>
);
