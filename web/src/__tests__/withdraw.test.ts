import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildConfig } from "../../scripts/withdraw/config";
import { derToRs, encodeAssertion } from "../../scripts/withdraw/withdraw";
import { ROUTES } from "@/lib/routes";

/** Todo 23 R10: the static withdraw page (public/withdraw), its config generator and its signature encoding. */
const N = 115792089210356248762697446949407573529996955224135760342422259061068512044369n;
const der = (r: bigint, s: bigint) => {
  const enc = (v: bigint) => {
    let h = v.toString(16);
    if (h.length % 2) h = `0${h}`;
    if (parseInt(h.slice(0, 2), 16) >= 0x80) h = `00${h}`;
    const b = h.match(/../g)!.map((x) => parseInt(x, 16));
    return [0x02, b.length, ...b];
  };
  const body = [...enc(r), ...enc(s)];
  return new Uint8Array([0x30, body.length, ...body]);
};

describe("withdraw page", () => {
  it("is one static page with no outside hosts and a pending copy block", () => {
    const html = readFileSync("public/withdraw/index.html", "utf8");
    expect(html).toContain('data-copy="pending owner OK"');
    expect(html).toContain('<script type="module" src="./withdraw.js"></script>');
    expect(html).not.toMatch(/(src|href)="https?:\/\//);
    const js = readFileSync("public/withdraw/withdraw.js", "utf8");
    expect(js).not.toMatch(/import\s*\(?\s*["']https?:/);
    expect(js).toContain("eth_sendUserOperation");
  });

  it("is in the route registry, kept out of the sitemap", () => {
    const r = ROUTES.find((x) => x.path === "/withdraw");
    expect(r?.indexable).toBe(false);
  });

  it("takes every address from the deployment record (GEN-8)", () => {
    const rec = {
      chainId: 99901,
      deployBlock: 123,
      phase1: {
        addresses: { reloadEscrow: "0x00000000000000000000000000000000000000e1", rewardDistributor: "0x00000000000000000000000000000000000000d1" },
        args: { usdc: "0x00000000000000000000000000000000000000c1" },
      },
    };
    const c = buildConfig(rec, { rpc: "http://rpc", bundler: "http://b", paymaster: "http://p" });
    expect(c.reloadEscrow.toLowerCase()).toBe(rec.phase1.addresses.reloadEscrow);
    expect(c.rewardDistributor.toLowerCase()).toBe(rec.phase1.addresses.rewardDistributor);
    expect(c.usdc.toLowerCase()).toBe(rec.phase1.args.usdc);
    expect(c.deployBlock).toBe(123);
    expect(c.paymasterUrl).toBe("http://p");
    expect(buildConfig(rec, { rpc: "x", bundler: "y", "no-sponsor": "true" }).paymasterUrl).toBeNull();
    expect(() => buildConfig({ chainId: 1 }, { rpc: "x", bundler: "y" })).toThrow();
  });

  it("normalises s to the low half and finds the type field", () => {
    const high = N - 5n;
    expect(derToRs(der(7n, high))).toEqual({ r: 7n, s: 5n });
    expect(derToRs(der(9n, 4n))).toEqual({ r: 9n, s: 4n });
    const cd = '{"type":"webauthn.get","challenge":"x","origin":"http://localhost"}';
    const sig = encodeAssertion(new Uint8Array(37), cd, der(1n, high), true);
    expect(sig.startsWith("0x")).toBe(true);
    expect(() => encodeAssertion(new Uint8Array(37), '{"type":"webauthn.create"}', der(1n, 2n), true)).toThrow();
  });
});
