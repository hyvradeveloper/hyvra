import type { BrowserContext, Page } from "@playwright/test";

/** A CDP virtual authenticator (ctap2, internal, resident key, user verified) on one page's context. */
export async function addAuthenticator(context: BrowserContext, page: Page): Promise<{ id: string }> {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const r = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { id: r.authenticatorId };
}
