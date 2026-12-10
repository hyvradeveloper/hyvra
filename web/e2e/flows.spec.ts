import { readFileSync } from "node:fs";
import path from "node:path";
import { pageText } from "./fixtures/copy";
import { autoreloadOn, dbValue, fund, providerCardId, rewardRun, setSupplierBalance, supplier, supplierCard, warp } from "./fixtures/fork";
import { injectWallet, walletAccount } from "./fixtures/wallet";
import { expect, test, type Session } from "./fixtures/site";

async function getCard(s: Session): Promise<void> {
  await s.openTab("Virtual card");
  await s.page.getByRole("button", { name: "Get your card" }).click();
  await expect(s.page.getByRole("button", { name: "Freeze card" })).toBeVisible();
}

const amountIn = (line: string) => Number(/([\d,]+\.\d+)/.exec(line)?.[1]?.replace(/,/g, "") ?? Number.NaN);

/**
 * Direct top-up through the real page (issue fee: the escrow reload form is gone): quote, confirm, then returns the
 * quote's lines. Mock supplier (the fork's IZIPAY_MODE=mock): no invoice, nothing to pay; izipay credits the card at
 * once and card.payment follows it to done. A live izipay top-up adds the PayStep (lines, one passkey prompt).
 */
async function topup(s: Session, amount: string): Promise<{ onCard: number; total: number }> {
  const p = s.panel("Reload your card");
  await p.getByLabel("Amount · USD").fill(amount);
  await p.getByRole("button", { name: "Get a quote" }).click();
  const q = p.locator("[data-quote]");
  await expect(q).toBeVisible();
  const onCard = amountIn(await q.locator('[data-line="on-card"]').innerText());
  const total = amountIn(await q.locator('[data-line="total"]').innerText());
  await p.getByRole("button", { name: "Confirm reload" }).click();
  return { onCard, total };
}

/** Fills the allocation picker. It re-reads the saved mix (rewards.getMix) when it loads and would overwrite early typing, so fill until the values hold. */
async function fillMix(pk: ReturnType<Session["panel"]>, mix: Record<"HYPE" | "kHYPE" | "USDC", string>): Promise<void> {
  await expect(async () => {
    for (const [a, v] of Object.entries(mix)) await pk.getByLabel(`${a} · %`, { exact: true }).fill(v);
    await new Promise((r) => setTimeout(r, 700));
    for (const [a, v] of Object.entries(mix)) await expect(pk.getByLabel(`${a} · %`, { exact: true })).toHaveValue(v, { timeout: 500 });
  }).toPass({ timeout: 30_000, intervals: [500] });
}

test("R1 register-and-sign-in", async ({ s }) => {
  await s.register();
  await expect(s.page.getByText("Welcome back.")).toBeVisible();
  await expect(s.page.locator(".big b")).toHaveText("0.00");
  await s.shot("overview");
  await s.page.reload();
  await expect(s.page.getByRole("heading", { level: 1, name: "Hyvra Dashboard" })).toBeVisible();
  await s.shot("still-signed-in-after-reload");
  await s.openTab("Settings");
  await s.page.getByRole("button", { name: "Sign out" }).click();
  await expect(s.page.getByRole("heading", { name: "Sign in to your account" })).toBeVisible();
  await s.shot("signed-out");
  // every test shares one IP and the API limits sign-in options per minute: a RATE_LIMITED answer waits and retries
  const dash = s.page.getByRole("heading", { level: 1, name: "Settings" }).or(s.page.getByRole("heading", { level: 1, name: "Hyvra Dashboard" }));
  for (let attempt = 0; attempt < 6; attempt++) {
    await s.page.getByRole("button", { name: "Sign in with passkey" }).click();
    await expect(dash.or(s.page.getByRole("alert").filter({ hasText: "RATE_LIMITED" }))).toBeVisible({ timeout: 30_000 });
    if (await dash.isVisible()) break;
    s.rateLimited += 1;
    await s.page.waitForTimeout(15_000);
  }
  // signed in again: the dashboard is back (the view it lands on follows the page hash, which differs by viewport)
  await expect(s.page.getByRole("heading", { level: 1, name: "Settings" }).or(s.page.getByRole("heading", { level: 1, name: "Hyvra Dashboard" }))).toBeVisible();
  await s.shot("signed-in-again");
});

test("R2 fund-shows-routes", async ({ s }) => {
  await s.register();
  const acct = await s.account();
  await s.openTab("Account balance");
  const own = s.page.locator(".detail-line", { hasText: "Your Elysium address" }).locator("strong");
  await expect(own).toBeVisible();
  expect((await own.innerText()).toLowerCase()).toBe(acct.address.toLowerCase());
  await s.shot("routes");
  fund(acct.address, 300);
  const t0 = Date.now();
  await expect(async () => {
    await s.refocus();
    await expect(s.page.locator(".account-amount")).toContainText("300.00", { timeout: 1000 });
  }).toPass({ timeout: 20_000, intervals: [500] });
  test.info().annotations.push({ type: "note", description: `balance showed 300.00 ${Date.now() - t0} ms after fund returned` });
  await s.shot("funded-300");
});

const phase = (s: Session) => s.page.locator("[data-pay-phase]");
const micros = (usd: number) => BigInt(Math.round(usd * 1e6));

test("R3 topup-direct", async ({ s }) => {
  await s.register();
  const acct = await s.account();
  fund(acct.address, 300);
  await getCard(s);
  const cardId = providerCardId(acct.address);
  const before = { acct: BigInt((await s.account()).usdc), card: BigInt(supplierCard(cardId).balance) };
  await s.shot("card");
  const q = await topup(s, "100.00");
  expect(q.onCard).toBeGreaterThan(0);
  expect(q.onCard).toBeLessThan(100);
  expect(q.total).toBeGreaterThanOrEqual(100);
  await s.shot("quote-confirmed");
  // money: the supplier card gets exactly the quoted on-card amount; the mock top-up has no invoice, so nothing leaves
  // the account (a live top-up pays its invoice from the account through Relay: cards/pay.fork.test.ts)
  await expect.poll(() => BigInt(supplierCard(cardId).balance) - before.card, { timeout: 120_000 }).toBe(micros(q.onCard));
  expect(BigInt((await s.account()).usdc)).toBe(before.acct);
  await s.shot("money-moved");
  // the page follows card.payment and ends on done
  await expect(phase(s)).toHaveAttribute("data-pay-phase", "done", { timeout: 90_000 });
  await s.shot("done");
});

test("R4 topup-rejected", async ({ s }) => {
  await s.register();
  const acct = await s.account();
  fund(acct.address, 300);
  await getCard(s);
  const cardId = providerCardId(acct.address);
  supplier("fail", cardId);
  const start = BigInt((await s.account()).usdc);
  await topup(s, "20.00");
  // izipay rejects the top-up: the payment goes to review with a support id; nothing moved
  await expect(phase(s)).toHaveAttribute("data-pay-phase", "review", { timeout: 60_000 });
  await expect(s.page.locator("[data-support-id]")).toBeVisible();
  await s.shot("review");
  expect(BigInt((await s.account()).usdc)).toBe(start);
  expect(BigInt(supplierCard(cardId).balance)).toBe(0n);
  supplier("ok", cardId);
});

/** After "Get a quote": wait for a quote or a refusal; a quote is then confirmed so the build is refused too. */
async function settle(p: ReturnType<Session["panel"]>): Promise<void> {
  await expect(p.locator("[data-quote], [role=alert]").first()).toBeVisible();
  if (await p.locator("[data-quote]").isVisible()) await p.getByRole("button", { name: "Confirm reload" }).click();
}

const REFUSED = /status of 4\d\d .*\/trpc\/card\.(topupQuote|topup)/;

test("R5 reload-at-cap", async ({ s }) => {
  s.allowed.push(REFUSED);
  await s.register();
  const acct = await s.account();
  fund(acct.address, 600);
  await getCard(s);
  const cardId = providerCardId(acct.address);
  const q = await topup(s, "250.00");
  await expect(phase(s)).toHaveAttribute("data-pay-phase", "done", { timeout: 60_000 });
  await expect.poll(() => BigInt(supplierCard(cardId).balance), { timeout: 120_000 }).toBe(micros(q.onCard));
  await s.shot("250-accepted");
  // the 250 USDC account day cap counts direct top-ups: the next one is refused
  await s.page.reload();
  const p = s.panel("Reload your card");
  await p.getByLabel("Amount · USD").fill("10.00");
  await p.getByRole("button", { name: "Get a quote" }).click();
  await settle(p);
  const alert = p.getByRole("alert");
  await expect(alert).toBeVisible();
  await s.shot("refused");
  expect((await alert.innerText()).length).toBeGreaterThan(10);
  test.info().annotations.push({ type: "note", description: `server message: ${await alert.innerText()}` });
});

test("R6 freeze", async ({ s }) => {
  s.allowed.push(REFUSED);
  await s.register();
  const acct = await s.account();
  fund(acct.address, 300);
  await getCard(s);
  await s.page.getByRole("button", { name: "Freeze card" }).click();
  await expect(s.page.getByRole("button", { name: "Unfreeze card" })).toBeVisible();
  await expect(s.page.getByText("Your card is frozen.")).toBeVisible();
  await s.shot("frozen");
  const p = s.panel("Reload your card");
  await p.getByLabel("Amount · USD").fill("10.00");
  await p.getByRole("button", { name: "Get a quote" }).click();
  await settle(p);
  await expect(p.getByRole("alert")).toContainText("Reloads are paused for this card.");  // the server's FROZEN_MESSAGE (the todo text "Unfreeze your card before reloading." exists nowhere in app or site)
  await s.shot("reload-refused");
  await s.page.getByRole("button", { name: "Unfreeze card" }).click();
  await expect(s.page.getByRole("button", { name: "Freeze card" })).toBeVisible();
  await s.shot("unfrozen");
});

test("R7 card-details", async ({ s }) => {
  await s.register();
  await getCard(s);
  const resp = s.page.waitForResponse((r) => r.url().includes("card.secrets"));
  await s.page.getByRole("button", { name: "Show card details" }).click();
  const r = await resp;
  expect(r.headers()["cache-control"] ?? "").toContain("no-store");
  // BACKLOG 108: number, expiry and CVV inline (mock supplier: fake test values)
  await expect(s.page.locator("[data-card-details]")).toContainText("Card number");
  await expect(s.page.getByRole("button", { name: "Hide card details" })).toBeVisible();
  expect(await s.page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("2221");
  await s.shot("details-shown");
  await s.openTab("Activity");
  await s.openTab("Virtual card");
  await expect(s.page.getByRole("button", { name: "Show card details" })).toBeVisible();
  await expect(s.page.locator("[data-card-details]")).toHaveCount(0);
  await s.shot("details-gone-after-tab-change");
});

test("R8 auto-reload", async ({ s }) => {
  // escrow and the keeper are auto-reload only, and auto-reload is off at launch (issue fee): run with
  // AUTORELOAD_ENABLED=true in the fork env to cover it
  test.skip(!autoreloadOn(), "auto-reload is off in the fork env (launch default)");
  await s.register();
  const acct = await s.account();
  fund(acct.address, 300);
  await getCard(s);
  const cardId = providerCardId(acct.address);
  setSupplierBalance(cardId, 5_000_000n);
  const p = s.panel("Auto-reload policy");
  await p.getByLabel("Floor · USDC").fill("25.00");
  await p.getByLabel("Target · USDC").fill("100.00");
  await p.getByLabel("Daily cap · USDC").fill("250.00");
  await p.getByLabel("Maximum per reload · USDC").fill("100.00");
  await p.getByRole("button", { name: "Save policy" }).click();
  await expect(s.page.getByRole("status").filter({ hasText: "auto-reload policy has been saved" })).toBeVisible({ timeout: 60_000 });
  await s.shot("policy-saved");
  // the keeper (worker job autoreload:pass) tops the card up from 5 USDC (< floor 25)
  await expect.poll(() => BigInt(supplierCard(cardId).balance), { timeout: 240_000, intervals: [3000] }).toBeGreaterThan(5_000_000n);
  await s.shot("keeper-topped-up");
  const bal = BigInt(supplierCard(cardId).balance);
  expect(bal).toBeLessThanOrEqual(105_000_000n);
  await s.page.getByRole("button", { name: "Turn off auto-reload" }).click();
  await expect(s.page.getByRole("button", { name: "Turn off auto-reload" })).toHaveCount(0, { timeout: 60_000 });
  await s.shot("policy-cleared");
});

async function claimNumber(s: Session): Promise<string> {
  await s.openTab("Account balance");
  await s.page.getByRole("button", { name: "Get your account number" }).click();
  const num = s.page.locator(".detail-line", { hasText: "Account number" }).locator("strong");
  // the number is written when the worker's indexer applies the register event (about one pass a minute); the page re-reads on focus
  await expect(async () => {
    await s.refocus();
    await expect(num).toHaveText(/^HYVRA-\d{8}$/, { timeout: 1500 });
  }).toPass({ timeout: 150_000, intervals: [4000] });
  return (await num.innerText()).trim();
}

test("R9 pay-a-user", async ({ s, newSession }) => {
  const b = await newSession("b-");
  await b.register();
  const numB = await claimNumber(b);
  await b.shot("b-number");
  await s.register();
  const a = await s.account();
  fund(a.address, 50);
  await s.openTab("Account balance");
  await expect(async () => {
    await s.refocus();
    await expect(s.page.locator(".account-amount")).toContainText("50.00", { timeout: 1500 });
  }).toPass({ timeout: 60_000, intervals: [1000] });
  const pay = s.panel("Pay a Hyvra user");
  await pay.getByLabel("Recipient").fill(numB);
  await pay.getByRole("button", { name: "Look up" }).click();
  await expect(pay.getByText(`Recipient found: ${numB}`)).toBeVisible();
  await pay.getByLabel("Amount · USDC").fill("5.00");
  await pay.getByRole("button", { name: "Send payment" }).click();
  await expect(s.page.getByRole("status").filter({ hasText: `Payment to ${numB} completed.` })).toBeVisible({ timeout: 60_000 });
  await s.shot("paid");
  const idOf = async (x: Session, sign: string) => {
    await x.openTab("Activity");
    let id = "";
    await expect(async () => {
      await x.refocus();
      const row = x.page.locator(".activity-table tbody tr", { hasText: "Payment" }).filter({ hasText: `${sign}5.00` }).first();
      const full = (await row.locator("small").first().innerText({ timeout: 1000 })).trim();
      id = full.slice(full.indexOf(":") + 1); // "<kind>:<ref>": pay_out on one side, pay_in on the other, one server ref
    }).toPass({ timeout: 120_000, intervals: [8000] });
    return id;
  };
  const idA = await idOf(s, "−");
  await s.shot("a-activity");
  const idB = await idOf(b, "+");
  await b.shot("b-activity");
  expect(idB).toBe(idA);
});

test("R10 rewards-mix", async ({ s }) => {
  s.allowed.push(/status of 400 .*\/trpc\/rewards\.setMix/); // the third asset is refused on purpose
  await s.register();
  await s.openTab("Cashback rewards");
  const menu = s.page.locator(".asset-options");
  await expect(menu).toBeVisible();
  const items = await menu.locator("button").evaluateAll((els) => els.map((e) => ({ text: (e as HTMLElement).innerText.replace(/\s+/g, " "), disabled: (e as HTMLButtonElement).disabled })));
  const find = (a: string) => items.find((i) => i.text.startsWith(a));
  for (const a of ["HYPE", "kHYPE", "USDC"]) expect(find(a), `${a} offered`).toBeTruthy();
  const stock = items.filter((i) => /Not offered/.test(i.text));
  expect(stock.length, "stock tokens shown as not offered").toBeGreaterThan(0);
  for (const i of stock) expect(i.text).not.toMatch(/^(HYPE|kHYPE|USDC) /);
  await s.shot("menu");
  const pk = s.panel("Reward allocation");
  // spec mix rules: a tier 0 account may hold at most two assets in any split, so the server refuses a third
  await pk.getByLabel("HYPE · %", { exact: true }).fill("50");
  await pk.getByLabel("kHYPE · %", { exact: true }).fill("30");
  await pk.getByLabel("USDC · %", { exact: true }).fill("20");
  await pk.getByRole("button", { name: "Save allocation" }).click();
  await expect(pk.getByRole("alert")).toContainText("tier 0 allows at most 2 assets in the mix");
  await s.shot("three-assets-refused");
  await pk.getByLabel("kHYPE · %", { exact: true }).fill("0");
  await pk.getByLabel("HYPE · %", { exact: true }).fill("70");
  await pk.getByLabel("USDC · %", { exact: true }).fill("30");
  await pk.getByRole("button", { name: "Save allocation" }).click();
  await expect(s.page.getByRole("status").filter({ hasText: "Reward mix saved" })).toBeVisible({ timeout: 30_000 });
  await s.shot("saved");
  await s.page.reload();
  const me = await s.account();
  const mix = dbValue(`select p.mix::text from reward_prefs p join accounts a on a.id = p.account_id where a.address = decode('${me.address.toLowerCase().slice(2)}','hex')`);
  expect(JSON.parse(mix)).toEqual({ HYPE: 70, USDC: 30 });
  await s.openTab("Cashback rewards");
  await s.shot("after-reload");
});

test("R11 hyperliquid-link", async ({ s }) => {
  const addr7 = await injectWallet(s.page);
  await s.register();
  await s.openTab("Cashback rewards");
  const hl = s.panel("HyperCore destination");
  await hl.getByLabel("HyperCore address").fill(addr7);
  await hl.getByRole("button", { name: "Sign with your wallet" }).click();
  await expect(async () => {
    await s.refocus();
    await expect(hl.locator(".detail-line", { hasText: addr7 })).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 150_000, intervals: [3000] });
  await s.shot("linked");
  const addr6 = walletAccount(6).address;
  await hl.getByLabel("HyperCore address").fill(addr6);
  await hl.getByRole("button", { name: "Sign with your wallet" }).click();
  const pending = hl.locator("p.field-note", { hasText: "Change takes effect at" });
  await expect(async () => {
    await s.refocus();
    await expect(pending).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 150_000, intervals: [3000] });
  const shown = (await pending.innerText()).split("Change takes effect at")[1].trim();
  const api = (await (await s.page.request.get(`${(await import("./fixtures/fork")).API}/trpc/hyper.get`)).json()) as { result: { data: { pending: { address: string; availableAt: string } } } };
  expect(shown).toBe(api.result.data.pending.availableAt);
  const hours = (Date.parse(api.result.data.pending.availableAt) - Date.now()) / 3_600_000;
  expect(hours, "plan: a changed address waits 6 h").toBeGreaterThan(5.5);
  expect(hours).toBeLessThan(6.5);
  await s.shot("pending-change");
  await hl.getByRole("button", { name: "Unlink" }).click();
  await expect(async () => {
    await s.refocus();
    await expect(hl.getByRole("button", { name: "Unlink" })).toHaveCount(0, { timeout: 1500 });
  }).toPass({ timeout: 150_000, intervals: [3000] });
  const after = (await (await s.page.request.get(`${(await import("./fixtures/fork")).API}/trpc/hyper.get`)).json()) as { result: { data: { linked: string | null; pending: unknown } } };
  expect(after.result.data.linked).toBeNull();
  await s.shot("unlinked");
});

test("R13 statement-csv", async ({ s }) => {
  await s.register();
  const acct = await s.account();
  fund(acct.address, 300);
  await getCard(s);
  const cardId = providerCardId(acct.address);
  const q = await topup(s, "20.00");
  await expect.poll(() => BigInt(supplierCard(cardId).balance), { timeout: 120_000 }).toBe(micros(q.onCard));
  // a mock top-up has no on-chain payment (no invoice): funding up to 350 (a second USDC transfer in) gives the table
  // its second row
  fund(acct.address, 350);
  await s.openTab("Activity");
  const rows = s.page.locator(".activity-table tbody tr");
  await expect(async () => {
    await s.refocus();
    expect(await rows.count()).toBeGreaterThanOrEqual(2);
  }).toPass({ timeout: 120_000, intervals: [8000] });
  await s.shot("activity");
  const table = await rows.evaluateAll((trs) => trs.map((tr) => { const td = tr.querySelectorAll("td"); return { id: td[0]?.querySelector("small")?.textContent?.trim() ?? "", title: td[0]?.querySelector("strong")?.textContent?.trim() ?? "", amount: td[3]?.textContent?.trim() ?? "" }; }));
  const dl = s.page.waitForEvent("download");
  await s.page.getByRole("button", { name: "Export statement" }).click();
  const file = await dl;
  const path = await file.path();
  const csv = (await (await import("node:fs/promises")).readFile(path, "utf8")).trim().split(/\r?\n/);
  const body = csv.slice(1);
  test.info().annotations.push({ type: "note", description: `csv header: ${csv[0]}; ${body.length} rows vs ${table.length} table rows` });
  expect(body.length).toBe(table.length);
  for (const r of table) {
    const ref = r.id.slice(r.id.indexOf(":") + 1); // the table shows "<kind>:<ref>", the CSV has the ref column
    const line = body.find((l) => l.includes(ref));
    expect(line, `csv has a row for ${r.id}`).toBeTruthy();
    // amount: the table shows a signed, formatted number; the CSV amount column (index 2) holds the same value, same sign
    const shown = Number((r.amount.match(/[\d,]+\.\d+/)?.[0] ?? "NaN").replace(/,/g, "")) * (/[−-]/.test(r.amount) ? -1 : 1);
    const csvAmount = Number(line!.split(",")[2]);
    expect(csvAmount, `amount of ${r.id}: table ${r.amount}, csv ${line}`).toBeCloseTo(shown, 6);
  }
});

test("R14 status-page", async ({ s }) => {
  await s.page.goto("/status/");
  await expect(s.page.getByRole("heading", { name: "Program status" })).toBeVisible();
  for (const t of ["Last reward run", "Pool size", "Float balances", "Caps in force"]) await expect(s.page.getByText(t).first()).toBeVisible();
  await expect(s.page.locator("[data-loadable=error]")).toHaveCount(0);
  await s.shot("status");
});

test("R15 no-console-errors-no-hscroll", async ({ s }) => {
  const tabs = ["Overview", "Account balance", "Virtual card", "Cashback rewards", "Activity", "Technology", "Settings"];
  for (const t of ["/", "/perspective/", "/status/", "/dashboard/"]) {
    await s.page.goto(t);
    await s.page.waitForLoadState("networkidle");
    await s.shot(`page${t.replaceAll("/", "-")}`);
  }
  await s.register();
  for (const t of tabs) {
    if (t === "Overview") continue;
    await s.openTab(t);
    await s.shot(`tab-${t.toLowerCase().replaceAll(" ", "-")}`);
  }
  test.info().annotations.push({ type: "note", description: `${s.views} views checked for horizontal scroll` });
});

test("R12 reward-run-visible @warp", async ({ s }) => {
  test.setTimeout(480_000);
  await s.register();
  const acct = await s.account();
  fund(acct.address, 300);
  await getCard(s);
  await s.openTab("Cashback rewards");
  const pk = s.panel("Reward allocation");
  await fillMix(pk, { HYPE: "50", kHYPE: "0", USDC: "50" });
  await pk.getByRole("button", { name: "Save allocation" }).click();
  await expect(s.page.getByRole("status").filter({ hasText: "Reward mix saved" })).toBeVisible({ timeout: 30_000 });
  // the shipped reward run (in-process, as the runner would) over a 400 USDC card purchase, then the 1 h veto window
  const run = rewardRun(acct.address, 400);
  test.info().annotations.push({ type: "note", description: `run: epoch ${run.epoch}, last step ${run.last}` });
  expect(run.last).toBeTruthy();
  await s.page.reload();
  await s.openTab("Cashback rewards");
  const hist = s.panel("Reward activity");
  await expect(hist.locator("tbody tr")).not.toHaveCount(0, { timeout: 30_000 });
  await s.shot("run-visible");
  await warp(3600 + 5);
  // the veto window has passed. rewards.history now returns the executed price and a tx per row (claim, else swap, else
  // root post; BACKLOG 75); the claim button (rewards.claimBuild + passkey UserOp) is covered by web/src/__tests__/history.test.tsx.
  await s.openTab("Cashback rewards");
  const routes = ["elysium:HYPE", "elysium:USDC"];
  const rows = await s.panel("Reward activity").locator("tbody tr").evaluateAll((trs) => trs.map((tr) => Array.from(tr.querySelectorAll("td")).map((td) => td.textContent?.trim() ?? "")));
  for (const r of routes) {
    const row = rows.find((c) => c[1] === r);
    expect(row, `row for ${r}`).toBeTruthy();
    expect(BigInt(row?.[2] ?? "0"), `${r} shows its units`).toBeGreaterThan(0n);
    expect(row?.[4], `${r} shows its status or transaction`).toMatch(/^(0x[0-9a-fA-F]{64}|posted|published|claimed)$/);
    if (r !== "elysium:USDC") expect.soft(row?.[3], `${r} shows the executed price`).not.toBe("–");
    expect.soft(row?.[4], `${r} shows its transaction`).toMatch(/^0x[0-9a-fA-F]{64}$/);
  }
  await s.shot("claimed");
  await s.openTab("Overview", "Hyvra Dashboard"); // the Overview view's h1 is the dashboard title
  await expect(s.page.locator(".cb")).toBeVisible();
  await expect(s.page.locator(".cb")).not.toContainText("0.00 USDC");
  await s.shot("overview-accrued");
});

test("R16 copy-unchanged", async ({ s }) => {
  const base = (JSON.parse(readFileSync(path.join(__dirname, "fixtures/copy-baseline.json"), "utf8")) as { viewports: Record<string, Record<string, string>> }).viewports[test.info().project.name] as Record<string, string>;
  for (const p of ["/", "/perspective/"]) {
    // whitespace-insensitive: the scene's scroll hint toggles a trailing space and the chapter-menu label with its state, the words are the copy
    const now = (await pageText(s.page, p)).replace(/\s+/g, "").replace(/(Readchapters)+/g, "$1").replace(/(Tap|Click)tobegin/g, "");
    await s.shot(`page${p.replaceAll("/", "-")}`);
    const b = (base[p] as string).replace(/\s+/g, "").replace(/(Readchapters)+/g, "$1").replace(/(Tap|Click)tobegin/g, "");
    let i = 0;
    while (i < b.length && b[i] === now[i]) i++;
    expect(now === b || now.includes(b), `text of ${p} equals the todo 18 import (or only adds the scene's loaded intro text); first difference at ${i}: baseline "${b.slice(Math.max(0, i - 40), i + 60)}" vs now "${now.slice(Math.max(0, i - 40), i + 60)}"`).toBe(true);
  }
});
