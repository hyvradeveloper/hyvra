# Hyvra Neobank

Three static routes: `/` (the Gutter landing page), `/dashboard/` (the account workspace), and `/perspective/` (the Aerie flight and supplementary architecture chapters).

## Run locally

Serve the `out` directory from the root of a static host. From this folder:

```sh
python3 -m http.server 4173 --bind 127.0.0.1 --directory out
```

Open http://127.0.0.1:4173/. The production output is already included.

## Edit and build

Use Node 20.19 or later. The current dependency lock is `package-lock.json`.

```sh
npm ci
npm run dev
npm run lint
npm run build
```

TypeScript and Tailwind CSS v4 are configured. `components.json` resolves shadcn components to `src/components/ui` through `@/components/ui`. Shared styles live in `src/app/globals.css`. `spinner-10.tsx` supplies the requested liquid loader between all three routes.

## Account behavior and backend handoff

Dashboard navigation supports Overview, Account balance, Virtual card, Cashback rewards, Activity, Technology and Settings, including browser back/forward and direct hash links. Account changes persist in localStorage. There is no connected API, wallet signer, card supplier or real transfer: this is the requested frontend implementation. Production copy intentionally omits prototype labels.

- Funding and payments update the account ledger independently, validate amounts, and reject overdrafts and invalid recipient numbers.
- Reloading preserves the card, moves balances, records activity and blocks a frozen card.
- Auto-reload checks floor, target, per-reload limit, daily cap, balance, frozen state and 90-day permission expiry. Saving a policy or updating the account evaluates the policy.
- Rewards support single assets, percentage allocations totalling 100%, Elysium/HyperCore routing, a 72-hour destination-change hold and immediate unlinking. Destination ownership uses a local confirmation flow; backend integration must replace it with EIP-712 signature verification.
- Stock-token preferences enforce the supplied regional policy in the UI. Actual geofencing, signed residence declarations and route availability must be enforced server-side before launch.
- CSV statements include recorded activity. Display-name and notification preferences persist.

The source of product copy is the supplied Hyvra Overview and Backend MD files. Backend-dependent values such as supplier fees are not invented. Real server-side validation, authentication, eligibility, live balances, reward execution, supplier webhooks and transaction status integration remain deployment work.

## Media

`public/media/hyvra-walkthrough.mp4` is the final 20-second video with the imprinted card mark and timed burned-in subtitles. The subtitles, narration and website copy use USDC. The player uses a versioned URL to avoid the previous cached video. `walkthrough.vtt` retains the corresponding caption timings.

The hero uses the exclusive-in-this-site Pexels 4451945 photograph by Vlada Karpovich, rendered monochrome with separate responsive crops. `STOCK-IMAGES.md` records all 24 unique stock-photo assignments. Original supplied Hyvra artwork remains in the feature sections. `public/assets/hero/hyvra-hero.mp4` is retained as an unused source asset, and is not shown over the new photo.

Aerie's flight engine, camera timeline, geometry and shader composition are retained from the supplied ZIP; its colors, copy, branding, navigation and chapter details are adapted. Direct chapter controls provide access on phones and keyboards.

See `QA-REPORT.md` for verification and remaining device-level limits.
