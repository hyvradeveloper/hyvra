export const footerData = {
  menu: { caption: "Explore", links: [
    { label: "Product", href: "#stories" }, { label: "Technology", href: "#topics" },
    { label: "Reward routes", href: "#archive" }, { label: "A closer look", href: "/perspective/" }, { label: "Dashboard", href: "/dashboard/" },
  ] },
  newsletter: { caption: "Built around you", text: "Your card. Your choice." },
  contact: { caption: "Community" },
  copyright: ["Hyvra Neobank", "2026"],
  privacy: { label: "Your dashboard", href: "/dashboard/" },
  backToTop: "Back to top ↑",
  issueTile: { number: "H", handle: "Hyvra Neobank" },
  tiles: ["photo", "issue", "photo", "photo", "photo", "photo"] as const,
};
