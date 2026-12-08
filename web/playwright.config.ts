import path from "node:path";
import { defineConfig } from "@playwright/test";

/**
 * Todo 21: the browser pass against the Elysium fork. Chromium only, one worker (the fork is one shared chain), the
 * static export served by scripts/fork/web-up.sh on localhost (never 127.0.0.1: the WebAuthn rpId is localhost).
 */
const site = `http://localhost:${process.env.WEB ?? "8860"}`;
export const REPORT_DIR =
  process.env.REPORT_DIR ?? path.resolve(__dirname, "../../docs/reports", `frontend-fork-${new Date().toISOString().slice(0, 10)}`);

export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  reporter: [["list"], ["./e2e/reporter.ts", { dir: REPORT_DIR }]],
  use: { baseURL: site, trace: "off", video: "off", screenshot: "off", ignoreHTTPSErrors: false },
  projects: [
    { name: "desktop", use: { browserName: "chromium", viewport: { width: 1440, height: 900 } } },
    { name: "mobile", use: { browserName: "chromium", viewport: { width: 390, height: 844 } } },
  ],
});
