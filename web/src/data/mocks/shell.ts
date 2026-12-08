export const shellData = {
  brand: "Hyvra",
  homeHref: "/",
  nav: [
    { label: "Product", href: "#stories", note: "Card, account and cashback" },
    { label: "Technology", href: "#topics", note: "Explore the design" },
    { label: "Routes", href: "#archive", note: "Elysium, HyperCore and HyperEVM" },
    { label: "A closer look", href: "/perspective/", note: "The architecture behind Hyvra" },
  ],
  subscribe: { label: "Dashboard", href: "/dashboard/" },
  menuLabel: "Menu",
  closeLabel: "Close",
  issue: ["Hyvra", "Neobank"],
  issueLine: "Hyvra Neobank · Your card. Your choice.",
  menuNote: ["Dashboard", "Your account, card and rewards"],
};
export type ShellData = typeof shellData;
