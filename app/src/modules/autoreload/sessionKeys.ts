import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { type Address, bytesToHex, type Hex, hexToBytes } from 'viem';
import { generatePrivateKey, type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { secrets } from '../../config';
import type { autoreloadRules } from '../../db/schema';
import { AppError } from '../../lib/errors';

/**
 * R5: one session key per account, generated here, stored only as AES-256-GCM ciphertext whose AAD is bound to the
 * account ("hyvra:autoreload:" + accountId). The plaintext key exists only inside this process (keeper signing); it
 * is never logged and never returned by the API. Format: "v1." + base64(iv 12 ‖ tag 16 ‖ ciphertext).
 */
export type RuleRow = typeof autoreloadRules.$inferSelect;

const VERSION = 'v1.';
const aad = (accountId: string) => Buffer.from(`hyvra:autoreload:${accountId}`, 'utf8');

let keyOverride: Hex | undefined;
/** Test hook: the key-encryption key (32 bytes hex). */
export function setSessionKeyEncKey(k: Hex | undefined): void {
  keyOverride = k;
}

function kek(): Buffer {
  const raw = keyOverride ?? secrets.AUTORELOAD_KEY_ENC_KEY;
  if (!raw) throw new AppError('CHAIN_STATE', 'Auto-reload is not available right now.', 503);
  const hex = raw.startsWith('0x') ? raw : `0x${raw}`;
  return Buffer.from(hexToBytes(hex as Hex));
}

export function encryptSessionKey(accountId: string, privateKey: Hex): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kek(), iv, { authTagLength: 16 });
  c.setAAD(aad(accountId));
  const ct = Buffer.concat([c.update(Buffer.from(hexToBytes(privateKey))), c.final()]);
  return VERSION + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function decrypt(accountId: string, enc: string): Hex {
  if (!enc.startsWith(VERSION)) throw new Error('session key: unknown format');
  const buf = Buffer.from(enc.slice(VERSION.length), 'base64');
  if (buf.length !== 12 + 16 + 32) throw new Error('session key: bad length');
  const d = createDecipheriv('aes-256-gcm', kek(), buf.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(aad(accountId));
  d.setAuthTag(buf.subarray(12, 28));
  // throws on a wrong AAD (another account's row) or any tampering
  return bytesToHex(Buffer.concat([d.update(buf.subarray(28)), d.final()]));
}

export async function newSessionKey(accountId: string): Promise<{ address: Address; enc: string }> {
  const pk = generatePrivateKey();
  const address = privateKeyToAccount(pk).address;
  return { address, enc: encryptSessionKey(accountId, pk) };
}

/** Throws if the AAD does not match (wrong account), the ciphertext was changed, or the address differs. */
export function loadSessionKey(
  rule: Pick<RuleRow, 'accountId' | 'sessionKeyEnc' | 'sessionKeyAddress'>,
): PrivateKeyAccount {
  if (!rule.sessionKeyEnc) throw new Error('session key: deleted');
  const acct = privateKeyToAccount(decrypt(rule.accountId, rule.sessionKeyEnc));
  if (acct.address.toLowerCase() !== rule.sessionKeyAddress.toLowerCase())
    throw new Error('session key: address mismatch');
  return acct;
}
