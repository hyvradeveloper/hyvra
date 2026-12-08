/**
 * 07 Archive (Figma 9498:7399 · 9602:8449 · 9604:8071 · 9605:8089).
 * ⚠️ Placeholder issues — replace with the client's archive.
 */
export type ArchiveLetter = "s" | "n" | "w";
export type BandTone = "tomato" | "blue" | "pink";

export interface ArchiveIssue {
  number: string;
  title: string;
  date: string;
  letter: ArchiveLetter;
  band: BandTone;
  href: string;
}

export const archiveData = {
  label: "Networks",
  title: "Reward routes",
  link: { label: "Explore rewards", href: "/dashboard/#rewards" },
  issues: [
    { number: "Nº 13", title: "Elysium", date: "HYPE · kHYPE · USDC", letter: "s", band: "tomato", href: "/dashboard/#rewards" },
    { number: "Nº 12", title: "HyperCore", date: "USDC to a linked account", letter: "n", band: "blue", href: "/dashboard/#rewards" },
    { number: "Nº 11", title: "HyperEVM", date: "Planned eligible stock rewards", letter: "w", band: "pink", href: "/dashboard/#rewards" },
  ] as ArchiveIssue[],
};
