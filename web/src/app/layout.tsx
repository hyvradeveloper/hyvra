import type { Metadata, Viewport } from "next";


import {
  generateMetadata,
  generateViewport,
} from "@/utils/seo/generate-page-metadata";
import { getSiteStructuredData } from "@/utils/seo/structured-data";




import { JsonLd } from "@/components/common/json-ld";
import { originSyncScript } from "@/components/common/origin-sync";

import { SiteFrame } from "@/components/shell/site-frame";
import { shellData } from "@/data/mocks/shell";

import { SCROLL_TOP_SCRIPT, VIEWPORT_WIDTH_SCRIPT } from "@/lib/breakpoints";
import { siteConfig } from "@/lib/site";

import "@/app/globals.css";

export const metadata: Metadata = generateMetadata();
export const viewport: Viewport = generateViewport();

/**
 * The root layout. Keep it static: nothing here (or in any page) may read
 * `headers()` / `cookies()` — that renders every route per request. Robots are
 * told apart in `src/proxy.ts` instead (obsidian/frontend/robot-form.md).
 *
 * There is deliberately no `app/loading.tsx`: even one that returns `null`
 * wraps the page in a Suspense boundary, and the server then streams the whole
 * page inside `<div hidden>` — crawlers that don't run JS (most AI crawlers)
 * read a page whose content is hidden.
 */
export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {


  return (
    // `data-consent` is set on <html> by CONSENT_FLAG_SCRIPT before hydration.
    <html lang={siteConfig.locale.split("_")[0]} suppressHydrationWarning>
      <body className="font-sans antialiased">
        {/* Canonical + share URLs follow the origin serving the page. */}
        <script
          dangerouslySetInnerHTML={{ __html: originSyncScript(siteConfig.url) }}
        />
        {/* --vw = the layout viewport (clientWidth, capped at 1920): the root
            font-size and the grid in globals.css are computed from it. */}
        <script dangerouslySetInnerHTML={{ __html: VIEWPORT_WIDTH_SCRIPT }} />
        {/* Reloads start at the first screen, not a remembered position. */}
        <script dangerouslySetInnerHTML={{ __html: SCROLL_TOP_SCRIPT }} />
        <JsonLd data={getSiteStructuredData({ type: "Organization", logo: "/hyvra-mark.svg" })} />
        <SiteFrame shell={shellData}>{children}</SiteFrame>
      </body>
    </html>
  );
}
