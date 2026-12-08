/**
 * 02 Stories (Figma 9520:7564 · 9602:8206 · 9604:7830 · 9605:7849).
 * ⚠️ Placeholder stories, people and numbers — replace with the client's.
 */
import type { Topic } from "@/components/ui/tag";

export interface Story {
  id: string;
  number: string;
  time: string;
  topic: Topic;
  title: string;
  /** The 1440 break, where the frame sets one. */
  titleLines?: [string, string];
  dek: string;
  credit: string;
  photoAlt: string;
  href: string;
}


export const storiesData = {
  label: "Product",
  title: "Your card. Your choice.",
  quote: "One reloadable card, a passkey account and weekly cashback in assets you choose.",
  byline: "Hyvra Neobank",
  stats: "Built for the Hyperliquid ecosystem",
  feature: {
    id: "story-01", number: "01", time: "Card", topic: "places",
    title: "One card, ready to reload",
    titleLines: ["One card,", "ready to reload"],
    dek: "Hyvra is building a virtual card you can keep and reload. A reload goes through an escrow designed to settle or refund.",
    credit: "Reloadable virtual card · Elysium USDC",
    photoAlt: "Hyvra editorial artwork about keeping one reloadable card",
    href: "/dashboard/#balance",
  } as Story,
  rows: [
    { id: "story-02", number: "02", time: "Account", topic: "food",
      title: "An account you control", dek: "Sign in with a passkey. The planned smart account holds USDC on Elysium and supports sponsored gas for eligible actions.",
      credit: "Passkeys · Sponsored gas", photoAlt: "Hyvra passkey artwork", href: "/dashboard/#technology" },
    { id: "story-03", number: "03", time: "Rewards", topic: "music",
      title: "Cashback in your chosen asset", dek: "Pick a weekly reward asset or route USDC to your linked HyperCore account.",
      credit: "Weekly batches · Asset choice", photoAlt: "Hyvra weekly cashback artwork", href: "/dashboard/#rewards" },
  ] as Story[],
};
