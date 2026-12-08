/**
 * 04 Topics (Figma 9520:7605 · 9602:8247 · 9604:7869 · 9605:7887).
 * ⚠️ Placeholder counts — replace with the client's.
 */
import type { Topic } from "@/components/ui/tag";

/** Which corners are round (TL, TR, BR, BL) — the same shape at every frame. */
export type Corners = [boolean, boolean, boolean, boolean];

export const topicsData = {
  label: "Technology",
  title: "How Hyvra works",
  text: "Explore the account, card reloads, and planned reward routes.",
  cells: [
    { topic: "people", name: "Passkeys", posts: "Account access", corners: [true, false, false, true] },
    { topic: "places", name: "Virtual card", posts: "Reloadable", corners: [false, false, false, false] },
    { topic: "food", name: "Reload escrow", posts: "Settle or refund", corners: [false, true, true, false] },
    { topic: "music", name: "Cashback", posts: "Weekly batches", corners: [true, true, true, true] },
    { topic: "objects", name: "Auto-reload", posts: "Opt-in rules", corners: [true, false, true, false] },
    { topic: "style", name: "HyperCore", posts: "Linked account", corners: [false, true, false, true] },
  ] as { topic: Topic; name: string; posts: string; corners: Corners }[],
};
