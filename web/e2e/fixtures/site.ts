import { mkdirSync } from "node:fs";
import path from "node:path";
import { test as base, expect, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import { REPORT_DIR } from "../../playwright.config";
import { addAuthenticator } from "./authenticator";
import { API } from "./fork";

export { expect };

/** One signed-in-or-not browser page with its console errors, screenshots and the horizontal-scroll check. */
export class Session {
  errors: string[] = [];
  expected401 = 0;
  known400 = 0;
  /** Network errors a test provokes on purpose (a refused reload); counted, not failed. */
  allowed: RegExp[] = [];
  refused = 0;
  rateLimited = 0;
  views = 0;
  private step = 0;
  constructor(public page: Page, public context: BrowserContext, private info: TestInfo, public label = "") {
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      const line = `${m.text()} @ ${m.location().url}`;
      // The signed-out gate is decided by auth.me answering 401; Chromium logs that network status as a console error.
      // Known and accepted (finding in docs/handoffs/21.md); any other error counts.
      if (/status of 401 .*@ .*\/trpc\/auth\.me$/.test(line)) this.expected401 += 1;
      // reload.status 400: the page polls with the orderRef, the API wants the numeric order id (finding 2); each of
      // those tests already fails on its own soft assertion, so the same root cause is not counted twice here.
      else if (/status of 400 .*@ .*\/trpc\/reload\.status\?/.test(line)) this.known400 += 1;
      // the shared-IP registration limit (see register())
      else if (/status of 429 .*\/trpc\/(account\.(register|registerOptions)|auth\.loginOptions)/.test(line)) this.rateLimited += 1;
      else if (this.allowed.some((r) => r.test(line))) this.refused += 1;
      else this.errors.push(line);
    });
    page.on("pageerror", (e) => this.errors.push(`pageerror: ${e.message}`));
  }

  /** Screenshot into docs/reports/frontend-fork-<date>/<test>-<viewport>-<step>.png */
  async shot(name: string): Promise<void> {
    mkdirSync(REPORT_DIR, { recursive: true });
    const slug = this.info.title.split(" ")[0].replace(/[^a-z0-9-]/gi, "");
    this.step += 1;
    await this.page.screenshot({ path: path.join(REPORT_DIR, `${slug}-${this.info.project.name}-${this.label}${String(this.step).padStart(2, "0")}-${name}.png`), fullPage: false });
    await this.noHScroll();
  }

  /** R15: scrollWidth <= innerWidth on every visited view. */
  async noHScroll(): Promise<void> {
    const [sw, iw] = await this.page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    this.views += 1;
    expect(sw, `horizontal scroll: scrollWidth ${sw} > innerWidth ${iw} at ${this.page.url()}`).toBeLessThanOrEqual(iw);
  }

  /** The panel section with this heading. */
  panel(heading: string) {
    return this.page.locator("section.panel", { has: this.page.getByRole("heading", { name: heading, exact: true }) });
  }

  /** Re-reads the page's queries (the dashboard refreshes on window focus). */
  async refocus(): Promise<void> {
    await this.page.evaluate(() => window.dispatchEvent(new Event("focus")));
  }

  async openTab(label: string): Promise<void> {
    const menu = this.page.getByRole("button", { name: "Show dashboard navigation" });
    if ((await menu.isVisible()) && (await menu.getAttribute("aria-expanded")) === "false") await menu.click();
    await this.page.getByRole("link", { name: label, exact: true }).click();
    await expect(this.page.getByRole("heading", { level: 1, name: label })).toBeVisible();
  }

  /**
   * Registers a passkey account on the gate and waits for the dashboard. The API limits registrations to 10 a minute
   * per IP and every test here shares one IP, so a RATE_LIMITED answer waits and tries again (a person would too).
   */
  async register(): Promise<void> {
    await this.page.goto("/dashboard/");
    for (let attempt = 0; attempt < 8; attempt++) {
      await this.page.getByRole("button", { name: "Create an account with a passkey" }).click();
      const done = this.page.getByRole("heading", { level: 1, name: "Hyvra Dashboard" });
      const limited = this.page.getByRole("alert").filter({ hasText: "RATE_LIMITED" });
      await expect(done.or(limited)).toBeVisible({ timeout: 30_000 });
      if (await done.isVisible()) return;
      this.rateLimited += 1;
      await this.page.waitForTimeout(15_000);
    }
    throw new Error("registration stayed rate limited");
  }

  /** The signed-in account's own address and number, read from the API as the page does. */
  async account(): Promise<{ address: string; number: string | null; usdc: string }> {
    const get = async (p: string) => {
      const r = await this.page.request.get(`${API}/trpc/${p}`);
      return ((await r.json()) as { result: { data: Record<string, unknown> } }).result.data;
    };
    const me = (await get("auth.me")) as { address: string; number: string | null };
    const bal = (await get("account.get")) as { balances: { USDC: { raw: string } } };
    return { address: me.address, number: me.number, usdc: bal.balances.USDC.raw };
  }
}

type Fixtures = { s: Session; newSession: (label: string) => Promise<Session> };

export const test = base.extend<Fixtures>({
  s: async ({ page, context }, provide, info) => {
    await addAuthenticator(context, page);
    const s = new Session(page, context, info);
    await provide(s);
    expect(s.errors, "console errors").toEqual([]);
  },
  newSession: async ({ browser }, provide, info) => {
    const made: Session[] = [];
    await provide(async (label: string) => {
      const context = await browser.newContext({ viewport: info.project.use.viewport ?? undefined });
      const page = await context.newPage();
      await addAuthenticator(context, page);
      const s = new Session(page, context, info, label);
      made.push(s);
      return s;
    });
    for (const s of made) {
      expect(s.errors, `console errors (${s.label})`).toEqual([]);
      await s.context.close();
    }
  },
});
