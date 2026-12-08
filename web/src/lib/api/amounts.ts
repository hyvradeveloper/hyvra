/** Amounts are base-unit strings plus decimals. No float maths anywhere (R3). */
export type Amount = { asset: string; chainId: number; raw: string; decimals: number };

const B0 = BigInt(0), B100 = BigInt(100), B10 = BigInt(10);
const INPUT = /^(\d{1,9})(?:\.(\d{1,2}))?$/;

/** "12.5" -> "12500000" (6 decimals). Returns null for 3+ decimals, zero, junk or out-of-range. */
export function fromInput(text: string, decimals = 6, allowZero = false): string | null {
  const m = INPUT.exec(text.trim());
  if (!m) return null;
  const cents = BigInt(m[1]) * B100 + BigInt((m[2] ?? "").padEnd(2, "0") || "0");
  if (cents === B0 && !allowZero) return null;
  return (cents * B10 ** BigInt(decimals - 2)).toString();
}

/** Base units -> "1,234.56" style string with exactly 2 decimals (truncated, never rounded up). */
export function toDisplay(raw: string, decimals = 6): string {
  const v = BigInt(raw || "0");
  const cents = v / B10 ** BigInt(decimals - 2);
  const s = cents.toString().padStart(3, "0");
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** Plain 2-decimal string for `money()` consumers: the only place a number is built, at render. */
export const renderNumber = (raw: string, decimals = 6): number => Number(toDisplay(raw, decimals));

/** Decimals of the assets the API names without saying (status float rows). USDC is 6, HYPE and kHYPE are 18. */
export const decimalsOf = (asset: string): number => (asset === "HYPE" || asset === "kHYPE" ? 18 : 6);
