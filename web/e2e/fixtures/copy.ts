import type { Page } from "@playwright/test";

/** The page's text as one whitespace-normalised string, without script, style and noscript content. */
export async function pageText(page: Page, url: string): Promise<string> {
  await page.goto(url);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(2500);
  return page.evaluate(() => {
    const clone = document.body.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("script, style, noscript, template").forEach((n) => n.remove());
    // the scene's start prompt ("Click to begin" with a pointer, "Tap to begin" on touch, absent until the scene is ready)
    // is state, not copy
    return (clone.textContent ?? "").replace(/\b(Tap|Click) to begin\b/g, "").replace(/\s+/g, " ").trim();
  });
}
