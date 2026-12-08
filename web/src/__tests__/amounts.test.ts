import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fromInput, toDisplay } from "@/lib/api/amounts";

describe("amounts", () => {
  it("round-trips every 2-decimal input in 0.01..250.00 and refuses 3+ decimals", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 25000 }), cents => {
      const text = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
      const raw = fromInput(text);
      expect(raw).not.toBeNull();
      expect(toDisplay(raw as string)).toBe(text);
      expect(raw).toBe(String(cents * 10000));
    }), { numRuns: 10000 });
    fc.assert(fc.property(fc.integer({ min: 0, max: 250 }), fc.integer({ min: 100, max: 999 }), (whole, frac) => {
      expect(fromInput(`${whole}.${frac}`)).toBeNull();
    }), { numRuns: 1000 });
    expect(fromInput("0")).toBeNull();
    expect(fromInput("1e3")).toBeNull();
    expect(fromInput("-1")).toBeNull();
  });
});
