/**
 * Todo 23 R13: nothing in the shutdown scripts moves funds by itself. No script under scripts/shutdown (here and the
 * backend/scripts/shutdown entry points) reads a private key, a keystore or a mnemonic, or builds a wallet client;
 * the only transactions are the user's own (withdraw page, passkey) and the owner's runbook steps. final-run.ts
 * calls the shipped runner, which signs with the runner key the worker already holds (not read here).
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DIRS = [import.meta.dir, resolve(import.meta.dir, '../../../scripts/shutdown')];
const BANNED = [
  /privateKey/i,
  /private[_ -]?key/i,
  /PRIVATE_KEY/,
  /keystore/i,
  /mnemonic/i,
  /createWalletClient/,
  /sendTransaction|sendRawTransaction|writeContract/,
  /--unlocked|eth_sendTransaction/,
  /\b(RUNNER|KEEPER|PUBLISHER|SIGNER|DEPLOYER)_KEY\b/,
];

describe('scripts/shutdown has no key use', () => {
  const files = DIRS.flatMap((d) =>
    readdirSync(d)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => join(d, f)),
  );
  test('finds the scripts', () => expect(files.length).toBeGreaterThanOrEqual(6));
  for (const f of files) {
    test(`${f.split('/').slice(-3).join('/')} is key-free`, () => {
      const src = readFileSync(f, 'utf8');
      for (const rx of BANNED)
        expect({ file: f, hit: rx.test(src) ? rx.source : null }).toEqual({ file: f, hit: null });
    });
  }
});
