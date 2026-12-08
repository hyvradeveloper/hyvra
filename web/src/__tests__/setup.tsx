import { vi } from "vitest";

vi.mock("next/image", () => ({ default: (p: Record<string, unknown>) => <span data-img={String(p.alt ?? "")} /> }));
vi.mock("next/link", () => ({ default: (p: { href: string; children: React.ReactNode }) => <a href={p.href}>{p.children}</a> }));
vi.mock("@/lib/passkey", () => ({
  signUserOp: vi.fn(async () => ({ opHash: "0x" + "ab".repeat(32) })),
  signIn: vi.fn(async () => ({ address: "0x1111111111111111111111111111111111111111" })),
  register: vi.fn(async () => ({ address: "0x1111111111111111111111111111111111111111" })),
}));
