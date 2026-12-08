/**
 * Todo 23 R12: the generated guide names exactly the deployed addresses (GEN-8, DOC-6): every 0x address in it is in
 * the deployment record, every recorded contract appears, and the exit table carries the exact function signatures.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { main, type Record, recordAddresses, renderGuide, sourcifyUrl } from './withdraw-guide';

const RECORD = resolve(import.meta.dir, '../../deployments/31337.json');
const rec = JSON.parse(readFileSync(RECORD, 'utf8')) as Record;
const site = 'https://app.example';
const guide = renderGuide(rec, { site, leavesUrl: `${site}/withdraw/leaves/` });

describe('withdraw-guide', () => {
  test('every address in the guide equals the deployment file, and every contract is listed', () => {
    const inGuide = new Set((guide.match(/0x[0-9a-fA-F]{40}/g) ?? []).map((a) => a.toLowerCase()));
    const inRecord = new Set(recordAddresses(rec).map((a) => a.toLowerCase()));
    expect(inGuide.size).toBeGreaterThan(5);
    for (const a of inGuide) expect(inRecord.has(a)).toBe(true);
    for (const a of inRecord) expect(inGuide.has(a)).toBe(true);
    for (const a of recordAddresses(rec)) expect(guide).toContain(sourcifyUrl(rec.chainId, a));
  });

  test('exact exit signatures and the leaves link', () => {
    expect(guide).toContain('`ReloadEscrow.refund(uint256 id)`');
    expect(guide).toContain(
      '`RewardDistributor.claim(uint64 epoch, address account, address asset, uint256 amount, bytes32[] proof)`',
    );
    expect(guide).toContain('`USDC.transfer(address to, uint256 amount)`');
    expect(guide).toContain(`${site}/withdraw/leaves/manifest.json`);
    expect(guide).toContain(`${site}/withdraw/`);
  });

  test('refuses a record with a missing or malformed contract address', () => {
    const bad = structuredClone(rec);
    bad.phase1.addresses.reloadEscrow = '0x1234';
    expect(() => renderGuide(bad, { site, leavesUrl: '' })).toThrow('ReloadEscrow');
  });

  test('main writes the file from the record', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'guide-')), 'WITHDRAW.md');
    expect(await main(['--record', RECORD, '--out', out, '--site', `${site}/`])).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(guide);
  });
});
