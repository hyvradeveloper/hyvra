import type { NextConfig } from "next";

import { assertApiOrigin } from "./src/env";

// F25 follow-up: fail the Vercel production build, not the live site, when the API origin is not set.
assertApiOrigin(process.env.NEXT_PUBLIC_API_ORIGIN || undefined, process.env.VERCEL_ENV);

const nextConfig: NextConfig = {
  // Drop the `X-Powered-By: Next.js` response header.
  poweredByHeader: false,
  output: "export",
  trailingSlash: true,
  turbopack: { root: process.cwd() },

  compiler: {
    // Strip `console.*` from production bundles, keeping error/warn for
    // monitoring. Left on in dev so logs stay available.
    removeConsole:
      process.env.NODE_ENV === "production"
        ? { exclude: ["error", "warn"] }
        : false,
  },

  images: {
    unoptimized: true,
    // Modern formats — smaller than JPEG/PNG; the browser picks what it supports.
    formats: ["image/avif", "image/webp"],
    // Breakpoints `next/image` uses to build `srcset`. `deviceSizes` covers
    // full-width images (aligned with the adaptive-grid breakpoints + retina);
    // `imageSizes` covers smaller, fixed-width images and icons.
    deviceSizes: [360, 640, 768, 1024, 1280, 1440, 1920, 2560],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
  },

  // Browser source maps only for a profiling build (`QA_SOURCEMAPS=1 yarn build`),
  // so `tools/qa/profile.mjs` can name the source file behind a long task.
  // Never on a normal build — they would ship the source to every visitor.
  productionBrowserSourceMaps: process.env.QA_SOURCEMAPS === "1",

  // React Compiler (automatic memoisation) is an opt-in performance win.
  // It requires the `babel-plugin-react-compiler` dev dependency and routes
  // the build through Babel — enable once installed:
  // reactCompiler: true,
};

export default nextConfig;
