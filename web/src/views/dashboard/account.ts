export type WorkspaceTab = "overview" | "balance" | "cards" | "rewards" | "activity" | "technology" | "settings";
export const money = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const features = [
  { title: "Passkey access", label: "Smart account", description: "Sign in with a passkey to a smart account you control on Elysium. Your account and card balance are kept separate." },
  { title: "Reload escrow", label: "Virtual card", description: "Keep one virtual card. Each reload has two outcomes: settlement to the card program or a refund to the funding account." },
  { title: "Auto-reload", label: "Your limits", description: "Choose a floor, target balance and daily cap. An opt-in policy limits the session key to reloading your own card." },
  { title: "Weekly cashback", label: "Reward batches", description: "Select HYPE, kHYPE or USDC. Weekly conversion batches group the same asset together, with public transaction records." },
  { title: "Linked HyperCore", label: "Your destination", description: "Link a HyperCore address you control. The delivery design verifies address ownership by signature and never requires its private key." },
  { title: "Sponsored gas", label: "Account access", description: "Eligible account and card operations use sponsored gas, so everyday actions do not need a separate gas top-up." },
  { title: "Reward choices", label: "Asset selection", description: "Your reward preference applies to the next weekly run. The product design also supports mixed allocations across eligible assets." },
  { title: "HyperEVM rewards", label: "Eligibility", description: "The stock-token route uses HyperEVM and an eligible-asset list. Availability depends on region, eligibility and route readiness." },
  { title: "Card controls", label: "Everyday spending", description: "Keep the same virtual card number, review activity, freeze the card, and manage the balance you want available for spending." },
];
export const tabs: { id: WorkspaceTab; label: string; icon: string }[] = [
  { id: "overview", label: "Overview", icon: "home" },
  { id: "balance", label: "Account balance", icon: "balance" },
  { id: "cards", label: "Virtual card", icon: "card" },
  { id: "rewards", label: "Cashback rewards", icon: "reward" },
  { id: "activity", label: "Activity", icon: "activity" },
  { id: "technology", label: "Technology", icon: "key" },
  { id: "settings", label: "Settings", icon: "settings" },
];
