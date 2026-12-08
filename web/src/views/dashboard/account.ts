export type RewardAsset = "HYPE" | "kHYPE" | "USDC";
export type WorkspaceTab = "overview" | "balance" | "cards" | "rewards" | "activity" | "technology" | "settings";
export type Transaction = { id: string; title: string; category: "Funding" | "Card reload" | "Payment" | "Cashback"; amount: number; date: string };
export type Account = {
  version: 1;
  name: string;
  balance: number;
  cardBalance: number;
  frozen: boolean;
  reward: RewardAsset;
  linkedAddress: string;
  pendingAddress?: string;
  addressAvailableAt?: string;
  rewardMix?: Record<RewardAsset, number>;
  usdcDestination?: "Elysium" | "HyperCore";
  stockReward?: "SPYon" | "QQQon" | "NVDAon" | "TSLAon";
  stockRegion?: string;
  autoReload: boolean;
  floor: number;
  target: number;
  dailyCap: number;
  maxPerReload?: number;
  policyExpires?: string;
  notifications: boolean;
  transactions: Transaction[];
};
export const initialAccount: Account = {
  version: 1, name: "", balance: 125, cardBalance: 100, frozen: false,
  reward: "HYPE", linkedAddress: "", autoReload: false, floor: 25, target: 100, dailyCap: 250,
  notifications: true,
  transactions: [
    { id: "HYV-1043", title: "Weekly cashback", category: "Cashback", amount: 13.4, date: "2026-12-01T15:00:00.000Z" },
    { id: "HYV-1042", title: "Virtual card · 0428", category: "Card reload", amount: -100, date: "2026-12-01T14:30:00.000Z" },
    { id: "HYV-1041", title: "Account funding", category: "Funding", amount: 211.6, date: "2026-12-01T14:00:00.000Z" },
  ],
};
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

export function isAccount(value: unknown): value is Account {
  if (!value || typeof value !== "object") return false;
  const a = value as Partial<Account>;
  return a.version === 1 && typeof a.name === "string" && typeof a.balance === "number" && Number.isFinite(a.balance) && a.balance >= 0
    && typeof a.cardBalance === "number" && Number.isFinite(a.cardBalance) && a.cardBalance >= 0
    && ["HYPE", "kHYPE", "USDC"].includes(a.reward ?? "") && typeof a.linkedAddress === "string"
    && typeof a.frozen === "boolean" && typeof a.autoReload === "boolean" && typeof a.notifications === "boolean"
    && [a.floor, a.target, a.dailyCap].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)
    && Array.isArray(a.transactions) && a.transactions.every(t => typeof t.id === "string" && typeof t.title === "string" && typeof t.category === "string" && Number.isFinite(t.amount) && typeof t.date === "string");
}

/** Apply only the policy-authorized card action. All amounts use cent precision. */
export function applyAutoReload(account: Account, now = new Date()): Account {
  if (account.pendingAddress && account.addressAvailableAt && new Date(account.addressAvailableAt) <= now) account = { ...account, linkedAddress: account.pendingAddress, pendingAddress: undefined, addressAvailableAt: undefined };
  if (!account.autoReload || account.frozen || account.cardBalance >= account.floor || (account.policyExpires && new Date(account.policyExpires) <= now)) return account;
  const amount = Math.round((account.target - account.cardBalance) * 100) / 100;
  const spentToday = account.transactions.filter(t => t.title.startsWith("Auto-reload") && t.date.slice(0, 10) === now.toISOString().slice(0, 10)).reduce((sum, t) => sum + Math.abs(t.amount), 0);
  if (amount <= 0 || amount > (account.maxPerReload ?? 100) || amount + spentToday > account.dailyCap || amount > account.balance) return account;
  return { ...account, balance: Math.round((account.balance - amount) * 100) / 100, cardBalance: Math.round((account.cardBalance + amount) * 100) / 100,
    transactions: [{ id: `HYV-AUTO-${now.getTime().toString(36).toUpperCase()}`, title: "Auto-reload · 0428", category: "Card reload", amount: -amount, date: now.toISOString() }, ...account.transactions] };
}
