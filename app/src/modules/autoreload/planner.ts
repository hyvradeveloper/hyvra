/** R1 input: every amount in USDC micros. */
export type PlanInput = {
  balance: bigint;
  floor: bigint;
  target: bigint;
  maxPerReload: bigint;
  dailyCapLeft: bigint;
  accountDayCapLeft: bigint;
  globalDayCapLeft: bigint;
  minReload: bigint;
};

/**
 * R1 (pure): when the card is below its floor, top it up towards the target, bounded by every cap; 0 = no reload.
 * A result below `minReload` (the escrow and policy minimum, at least 1 USDC) is 0.
 */
export function planReload(i: PlanInput): bigint {
  if (i.balance >= i.floor) return 0n;
  let amount = i.target - i.balance;
  for (const cap of [i.maxPerReload, i.dailyCapLeft, i.accountDayCapLeft, i.globalDayCapLeft])
    if (cap < amount) amount = cap;
  if (amount <= 0n || amount < i.minReload) return 0n;
  return amount;
}
