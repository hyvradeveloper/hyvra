import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { sanctionedAddresses } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { closeRedis } from '../../lib/redis';
import {
  ensureSanctionsLoaded,
  parseSdnStream,
  refreshSanctions,
  SDN_URL,
  sanctionsDeps,
  snapshotDeps,
} from './sanctions';

let t: TestDb;
const savedDeps = { ...sanctionsDeps };
const savedSnap = { ...snapshotDeps };
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  Object.assign(sanctionsDeps, savedDeps);
  Object.assign(snapshotDeps, savedSnap);
  alertSettings.url = '';
});
afterAll(async () => {
  Object.assign(sanctionsDeps, savedDeps);
  Object.assign(snapshotDeps, savedSnap);
  await t.close();
  await closeRedis();
});

const hex = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const entry = (i: number, type: string, id: string) => `  <sdnEntry>
    <uid>${i}</uid><lastName>NAME ${i}</lastName><sdnType>Entity</sdnType>
    <idList>
      <id><uid>${i}1</uid><idType>${type}</idType><idNumber>${id}</idNumber></id>
    </idList>
  </sdnEntry>
`;
const head =
  '<?xml version="1.0"?>\n<sdnList>\n  <publshInformation>\n    <Publish_Date>12/07/2026</Publish_Date>\n  </publshInformation>\n';
const xmlOf = (n: number, from = 0) => {
  let s = head;
  for (let i = from; i < from + n; i++)
    s += entry(
      i,
      'Digital Currency Address - ETH',
      hex(i + 1)
        .toUpperCase()
        .replace('0X', '0x'),
    );
  return `${s}</sdnList>\n`;
};
const streamOf = (text: string, chunk: number) => {
  const bytes = new TextEncoder().encode(text);
  let pos = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (pos >= bytes.length) return c.close();
      c.enqueue(bytes.slice(pos, pos + chunk));
      pos += chunk;
    },
  });
};

describe('sanctions', () => {
  test('parse fixture', async () => {
    const xml =
      head +
      entry(1, 'Digital Currency Address - ETH', '0xAbCdEf0123456789aBcDeF0123456789abcdef01') +
      entry(2, 'Digital Currency Address - XBT', '1BoatSLRHtKNngkdXEeobR76b53LETtpyT') +
      entry(3, 'Digital Currency Address - USDT', '0x00000000000000000000000000000000000000aa') +
      entry(4, 'Digital Currency Address - ETH', '0x1234') +
      entry(5, 'Passport', '0x00000000000000000000000000000000000000bb') +
      entry(6, 'Digital Currency Address - ETH', '0xabcdef0123456789abcdef0123456789abcdef01') +
      '</sdnList>';
    // 7-byte chunks split every tag across chunk edges
    const p = await parseSdnStream(streamOf(xml, 7));
    expect(p.addresses).toEqual([
      '0x00000000000000000000000000000000000000aa',
      '0xabcdef0123456789abcdef0123456789abcdef01',
    ]);
    expect(p.date).toBe('2026-12-07');
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p.bytes).toBe(new TextEncoder().encode(xml).length);
    // PARSE-1: more than the cap is refused
    await expect(parseSdnStream(streamOf(xml, 64), 100)).rejects.toThrow('larger than');
  });

  test('linear time', async () => {
    const small = xmlOf(10_000);
    const big = xmlOf(20_000);
    const time = async (xml: string) => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const s = performance.now();
        const p = await parseSdnStream(streamOf(xml, 65_536));
        best = Math.min(best, performance.now() - s);
        expect(p.addresses.length).toBe(xml === small ? 10_000 : 20_000);
      }
      return best;
    };
    const a = await time(small);
    const b = await time(big);
    expect(b).toBeLessThan(1000); // PARSE-2: 20k entries in under a second
    expect(b / a).toBeLessThan(3.5); // twice the input, about twice the time
  });

  test('failed refresh keeps snapshot', async () => {
    sanctionsDeps.download = async () => streamOf(xmlOf(5), 4096);
    expect(await refreshSanctions()).toMatchObject({ count: 5 });
    sanctionsDeps.download = async () => {
      throw new Error('treasury down');
    };
    await expect(refreshSanctions()).rejects.toThrow('treasury down');
    expect((await t.db.select().from(sanctionedAddresses)).length).toBe(5);
    // a list that parses to nothing is also a failure, not a wipe
    sanctionsDeps.download = async () => streamOf(head + '</sdnList>', 4096);
    await expect(refreshSanctions()).rejects.toThrow('no addresses');
    expect((await t.db.select().from(sanctionedAddresses)).length).toBe(5);
    // a new good list replaces the old one in full
    sanctionsDeps.download = async () => streamOf(xmlOf(3, 100), 4096);
    await refreshSanctions();
    expect((await t.db.select().from(sanctionedAddresses)).length).toBe(3);
  });

  test('empty list refused at boot', async () => {
    // table empty: the committed snapshot loads
    await ensureSanctionsLoaded();
    const rows = await t.db.select().from(sanctionedAddresses);
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.every((r) => r.source === 'snapshot')).toBe(true);
    // table empty and snapshot empty: boot refuses
    await t.reset();
    snapshotDeps.snapshot = () => ({ date: '', sha256: '', addresses: [] });
    await expect(ensureSanctionsLoaded()).rejects.toThrow('refusing to start');
  });

  test('download only from the official host', async () => {
    expect(SDN_URL).toBe('https://www.treasury.gov/ofac/downloads/sdn.xml');
    const real = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (u: URL | string) => {
      urls.push(String(u));
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/sdn.xml' } });
    }) as typeof fetch;
    try {
      await expect(savedDeps.download()).rejects.toThrow('official host');
    } finally {
      globalThis.fetch = real;
    }
    expect(urls).toEqual([SDN_URL]);
  });
});
