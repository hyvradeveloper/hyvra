// Regenerates data/sanctions/sdn-evm.json from the official OFAC list (todo 16 R2). Run: bun scripts/refresh-sanctions-snapshot.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseSdnStream, sanctionsDeps } from '../src/modules/risk/sanctions';

const out = new URL('../data/sanctions/sdn-evm.json', import.meta.url).pathname;
const p = await parseSdnStream(await sanctionsDeps.download());
if (p.addresses.length === 0) throw new Error('no addresses parsed: not writing');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  `${JSON.stringify({ date: p.date, sha256: p.sha256, addresses: p.addresses }, null, 1)}\n`,
);
console.log(`wrote ${p.addresses.length} addresses, list date ${p.date}, sha256 ${p.sha256}`);
