/**
 * 05 Latest (Figma 9520:7633 · 9602:8275 · 9604:7897 · 9605:7915) — the
 * helix of 36 cards, slot 1 (lowest) to 36 (highest).
 * ⚠️ Placeholder posts — replace with the client's.
 */
import type { Topic } from "@/components/ui/tag";

export type CardFill = "surface" | "tomato" | "pink" | "blue" | "ink";

export type HelixCard =
  | { kind: "photo"; topic: Topic; href: string }
  | { kind: "post"; fill: CardFill; label: string; title: string; href: string }
  | { kind: "letter"; fill: CardFill; label: string; letter: string; href: string };

const P = (topic: Topic): HelixCard => ({ kind: "photo", topic, href: "/dashboard/#technology" });
const shop: HelixCard = { kind: "post", fill: "tomato", label: "Card", title: "Keep one virtual card", href: "/dashboard/#technology" };
const bus: HelixCard = { kind: "post", fill: "tomato", label: "Account", title: "Passkey sign-in", href: "/dashboard/#technology" };
const cassette: HelixCard = { kind: "post", fill: "blue", label: "Cashback", title: "Pick a payout asset", href: "/dashboard/#technology" };
const lighthouse: HelixCard = { kind: "post", fill: "pink", label: "Policy", title: "Set an auto-reload cap", href: "/dashboard/#technology" };
const shirts: HelixCard = { kind: "post", fill: "pink", label: "Rewards", title: "Link a HyperCore account", href: "/dashboard/#technology" };
const issue: HelixCard = { kind: "letter", fill: "blue", label: "Reloadable card", letter: "01", href: "#top" };
const g: HelixCard = { kind: "letter", fill: "ink", label: "Hyvra Neobank", letter: "H", href: "#top" };

export const latestData = {
  label: "Product details",
  title: "The Hyvra system",
  link: { label: "Open dashboard", href: "/dashboard/#technology" },
  hint: "Scroll to spin",
  count: "Card, account, rewards",
  cards: [
    P("objects"),
    { kind: "letter", fill: "tomato", label: "Elysium", letter: "US", href: "/dashboard/#technology" },
    P("places"),
    shop,
    issue,
    P("people"),
    bus,
    P("music"),
    cassette,
    P("food"),
    lighthouse,
    g,
    P("style"),
    shirts,
    P("people"),
    P("objects"),
    P("music"),
    P("places"),
    g,
    P("places"),
    P("objects"),
    { kind: "letter", fill: "blue", label: "Elysium", letter: "US", href: "/dashboard/#technology" },
    P("places"),
    shop,
    issue,
    P("people"),
    bus,
    P("music"),
    cassette,
    P("food"),
    lighthouse,
    g,
    P("style"),
    shirts,
    P("people"),
    P("objects"),
  ] as HelixCard[],
  /** The six posts, for screen readers and keyboards (the helix is a picture). */
  posts: [shop, bus, cassette, lighthouse, shirts].map((c) => c as Extract<HelixCard, { kind: "post" }>),
};
