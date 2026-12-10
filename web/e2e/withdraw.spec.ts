import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { autoreloadOn, fund, providerCardId, rewardRun, setSupplierBalance, supplier, warp } from "./fixtures/fork";
import { expect, test, type Session } from "./fixtures/site";

/**
 * Todo 23 R10/R11: the static withdraw page on the fork. A FRESH account (new virtual authenticator) registers, is
 * funded, earns a reward leaf and (auto-reload only, see below) has an escrow reload that is never filled; then the API
 * and the worker are STOPPED
 * (SIGSTOP by their recorded PIDs, never a pattern) and the page alone claims the leaf, refunds the order (sponsored
 * gas) and sends all USDC out paying its own gas in HYPE (R11: sponsor off). Every UserOp is signed by the passkey.
 *   FORK_PORTS=lane-23c (ports exported) bunx playwright test e2e/withdraw.spec.ts --project desktop
 */
const ROOT = path.resolve(__dirname, "../../");
const ELY = `http://127.0.0.1:${process.env.ELY_FORK ?? "8605"}`;
const SPONSOR = `http://127.0.0.1:${process.env.SPONSOR ?? "8728"}`;
const BUN = process.env.BUN ?? "/opt/homebrew/bin/bun";
const env = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin:/opt/homebrew/bin:${process.env.PATH}` };
const OUT = path.join(ROOT, "web/out/withdraw");

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(ELY, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}
const pad = (a: string) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const record = () => JSON.parse(readFileSync(path.join(ROOT, "app/deployments/31337-fork.json"), "utf8"));
async function usdcOf(addr: string): Promise<bigint> {
  return BigInt(await rpc<string>("eth_call", [{ to: record().phase1.args.usdc, data: `0x70a08231${pad(addr)}` }, "latest"]));
}

function writeConfig(sponsored: boolean): void {
  const args = ["run", "scripts/withdraw/config.ts", "--record", path.join(ROOT, "app/deployments/31337-fork.json"), "--rpc", ELY, "--bundler", SPONSOR, "--out", path.join(OUT, "config.json")];
  args.push(...(sponsored ? ["--paymaster", SPONSOR] : ["--no-sponsor"]));
  execFileSync(BUN, args, { cwd: path.join(ROOT, "web"), env });
}

/** SIGSTOP/SIGCONT the API and the worker by the PIDs up.sh recorded (shared Mac: never by pattern). */
function services(sig: "SIGSTOP" | "SIGCONT"): void {
  const pids = readFileSync(path.join(ROOT, ".fork/pids"), "utf8").split("\n").map((l) => l.trim().split(/\s+/));
  for (const name of ["api", "worker"]) {
    const pid = Number(pids.filter((p) => p[0] === name).at(-1)?.[1]);
    if (pid) process.kill(pid, sig);
  }
}

async function getCard(s: Session): Promise<void> {
  await s.openTab("Virtual card");
  await s.page.getByRole("button", { name: "Get your card" }).click();
  await expect(s.page.getByRole("button", { name: "Freeze card" })).toBeVisible();
}

test("R10 withdraw with the servers off, R11 own gas", async ({ s }) => {
  test.setTimeout(900_000);
  s.allowed.push(/./); // the API is stopped on purpose for the second half; the dashboard's own errors are not this test's subject
  await s.register();
  const acct = await s.account();
  fund(acct.address, 300);
  await getCard(s);
  // a leaf: the shipped reward run over a seeded purchase (scripts/fork/web-reward-run.ts), published after the veto window
  const run = rewardRun(acct.address, 400);
  expect(run.last).toBeTruthy();
  // issue fee: manual top-ups are paid directly (no escrow order); an escrow order comes only from auto-reload, off at
  // launch. With AUTORELOAD_ENABLED=true in the fork env the keeper opens one under the floor, the supplier rejects it
  // and the order stays Open past its 15 min deadline; otherwise the refund half is skipped.
  const escrow = autoreloadOn();
  if (escrow) {
    const cardId = providerCardId(acct.address);
    supplier("fail", cardId);
    setSupplierBalance(cardId, 5_000_000n);
    const p = s.panel("Auto-reload policy");
    await p.getByLabel("Floor · USDC").fill("25.00");
    await p.getByLabel("Target · USDC").fill("45.00");
    await p.getByLabel("Daily cap · USDC").fill("250.00");
    await p.getByLabel("Maximum per reload · USDC").fill("20.00");
    await p.getByRole("button", { name: "Save policy" }).click();
    await expect.poll(async () => usdcOf(acct.address), { timeout: 240_000, intervals: [3000] }).toBeLessThan(300_000_000n);
    const pids = readFileSync(path.join(ROOT, ".fork/pids"), "utf8").split("\n").map((l) => l.trim().split(/\s+/));
    const worker = Number(pids.filter((p) => p[0] === "worker").at(-1)?.[1]);
    process.kill(worker, "SIGSTOP");
  } else test.info().annotations.push({ type: "note", description: "auto-reload off (launch default): no escrow order, refund half skipped" });
  await warp(3_700);
  // the exported leaves (shipped export, proofs checked against the on-chain roots) and the page config
  execFileSync(BUN, ["--env-file=.fork/backend.env.fork", "run", "app/scripts/shutdown/export-leaves.ts", "--out", path.join(OUT, "leaves"), "--rpc", ELY], { cwd: ROOT, env });
  writeConfig(true);

  services("SIGSTOP");
  try {
    const api: string[] = [];
    s.page.on("request", (r) => { if (r.url().includes("/api/")) api.push(r.url()); });
    await s.page.goto(`/withdraw/?account=${acct.address}`);
    await s.page.getByRole("button", { name: "Open account" }).click();
    await expect(s.page.locator("#panel")).toBeVisible();
    const leaf = s.page.locator("#leaves li").first();
    await expect(leaf).toBeVisible({ timeout: 60_000 });
    const order = s.page.locator("#orders li").first();
    if (escrow) await expect(order).toBeVisible();
    await s.shot("withdraw-open");

    const before = await usdcOf(acct.address);
    // one leaf per asset in the account's mix: claim each until none is left
    for (let n = await s.page.locator("#leaves li").count(); n > 0; n--) {
      await s.page.locator("#leaves li").first().getByRole("button", { name: "Claim" }).click();
      await expect(s.page.locator("#status")).toContainText("Done.", { timeout: 120_000 });
      await expect(s.page.locator("#leaves li")).toHaveCount(n - 1, { timeout: 30_000 });
    }
    if (escrow) {
      await order.getByRole("button", { name: "Refund" }).click();
      await expect(s.page.locator("#status")).toContainText("Done.", { timeout: 120_000 });
    }
    await expect(s.page.locator("#orders li")).toHaveCount(0, { timeout: 30_000 });
    const afterRefund = await usdcOf(acct.address);
    if (escrow) expect(afterRefund).toBeGreaterThan(before);
    else expect(afterRefund).toBeGreaterThanOrEqual(before);
    await s.shot("claimed-and-refunded");

    // R11: sponsor off. No HYPE: the page says so and links the fund routes; with HYPE the account pays its own gas.
    writeConfig(false);
    // a claimed HYPE leaf may have left native HYPE on the account: start the own-gas case from zero
    await rpc("anvil_setBalance", [acct.address, "0x0"]);
    await s.page.reload();
    await s.page.getByRole("button", { name: "Open account" }).click();
    await expect(s.page.locator("#sponsor-off")).toBeVisible();
    await expect(s.page.locator("#gas-note")).toBeVisible();
    await expect(s.page.locator("#fund-routes")).toHaveAttribute("href", /dashboard/);
    await rpc("anvil_setBalance", [acct.address, "0xde0b6b3a7640000"]);
    await s.page.getByRole("button", { name: "Open account" }).click();
    await expect(s.page.locator("#gas-note")).toBeHidden();
    const to = `0x${Date.now().toString(16).padStart(40, "7")}`;
    await s.page.getByLabel("Send all USDC to this address").fill(to);
    await s.page.getByRole("button", { name: "Send all USDC" }).click();
    await expect(s.page.locator("#status")).toContainText("Done.", { timeout: 120_000 });
    expect(await usdcOf(acct.address)).toBe(0n);
    expect(await usdcOf(to)).toBe(afterRefund);
    const hype = BigInt(await rpc<string>("eth_getBalance", [acct.address, "latest"]));
    expect(hype).toBeLessThan(10n ** 18n); // the account paid its own gas
    await s.shot("sent-own-gas");
    expect(api, "the page never calls the API").toEqual([]);
  } finally {
    services("SIGCONT");
  }
});
