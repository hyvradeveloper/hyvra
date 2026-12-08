/**
 * Todo 20a: prepares the Elysium fork after anvil starts (idempotent; prints "skip" for parts already in place).
 *  1. Chain facts: code at USDC, WHYPE, kHYPE, Kernel factory, EntryPoint v0.7, Kyber router, the WebAuthn validator
 *     v0.0.3 and the P-256 verifier, on the fork (and the verifier on the HyperEVM fork); fails fast on a mismatch.
 *  2. Anvil's default accounts carry an EIP-7702 delegation on 99901 (23 bytes of code each, read 2026-12-08): a
 *     native transfer to them would run that code, so the fork clears it (fork state only).
 *  3. ArbSys shim at 0x64 (chain-facts F28).
 *  4. RIP-7212: anvil 1.8.4 has no flag for it, so the HyperEVM verifier's runtime code goes to 0x100, then a valid,
 *     an invalid and a high-s vector are checked. The live precompile accepts high s (chain-facts row "RIP-7212"), so
 *     the shim must too: the validator, not the precompile, refuses high s (todo 20b R2 proves that).
 *   bun run scripts/fork/prep.ts
 */
import { createHash } from 'node:crypto';
import { p256 } from '@noble/curves/p256';
import { type Hex, keccak256 } from 'viem';
import {
  anvilAccounts,
  assertFork,
  ELY_CHAIN,
  elyUrl,
  FACTS,
  HEVM_CHAIN,
  hevmUrl,
  markStep,
  rpc,
} from './lib';

const ely = elyUrl();
const hevm = hevmUrl();
const N = p256.CURVE.n;

const hex32 = (n: bigint) => n.toString(16).padStart(64, '0');

async function code(url: string, addr: string): Promise<Hex> {
  return rpc<Hex>(url, 'eth_getCode', [addr, 'latest']);
}

async function checkFacts(): Promise<void> {
  const want: [string, string][] = [
    ['USDC', FACTS.usdc],
    ['WHYPE', FACTS.whype],
    ['kHYPE', FACTS.khype],
    ['Kernel v3.3 factory', FACTS.kernelFactory],
    ['EntryPoint v0.7', FACTS.entryPoint],
    ['Kyber router', FACTS.kyberRouter],
    ['WebAuthn validator v0.0.3', FACTS.webauthnValidator],
    ['P-256 verifier', FACTS.p256Verifier],
  ];
  for (const [name, addr] of want) {
    const c = await code(ely, addr);
    if (c.length <= 2) throw new Error(`chain fact mismatch: no code for ${name} ${addr} on the fork`);
    console.log(`fact ok: ${name} ${addr} ${(c.length - 2) / 2} B`);
  }
  for (const [name, addr] of [
    ['Kernel v3.3 factory (HyperEVM)', FACTS.kernelFactory],
    ['P-256 verifier (HyperEVM)', FACTS.p256Verifier],
  ] as const) {
    const c = await code(hevm, addr);
    if (c.length <= 2)
      throw new Error(`chain fact mismatch: no code for ${name} ${addr} on the HyperEVM fork`);
    console.log(`fact ok: ${name} ${addr} ${(c.length - 2) / 2} B`);
  }
  const sym = await rpc<Hex>(ely, 'eth_call', [{ to: FACTS.usdc, data: '0x313ce567' }, 'latest']);
  if (BigInt(sym) !== 6n) throw new Error('chain fact mismatch: USDC decimals is not 6');
  const kd = await rpc<Hex>(ely, 'eth_call', [{ to: FACTS.khype, data: '0x313ce567' }, 'latest']);
  if (BigInt(kd) !== 18n) throw new Error('chain fact mismatch: kHYPE decimals is not 18');
}

async function clearDelegations(): Promise<void> {
  let cleared = 0;
  for (const { address } of anvilAccounts()) {
    if ((await code(ely, address)).length > 2) {
      await rpc(ely, 'anvil_setCode', [address, '0x']);
      cleared++;
    }
  }
  console.log(
    cleared ? `cleared EIP-7702 code on ${cleared} anvil accounts` : 'skip: anvil accounts have no code',
  );
}

async function shimArbSys(): Promise<void> {
  if ((await code(ely, FACTS.arbSys)) === FACTS.arbSysShim) return console.log('skip: ArbSys shim in place');
  await rpc(ely, 'anvil_setCode', [FACTS.arbSys, FACTS.arbSysShim]);
  const n = await rpc<Hex>(ely, 'eth_call', [{ to: FACTS.arbSys, data: '0xa3b1b31d' }, 'latest']);
  console.log(`ArbSys shim set: arbBlockNumber() = ${BigInt(n)}`);
}

async function p256Call(input: string): Promise<boolean> {
  const out = await rpc<Hex>(ely, 'eth_call', [{ to: FACTS.p256Precompile, data: `0x${input}` }, 'latest']);
  return out.length === 66 && BigInt(out) === 1n;
}

async function installP256(): Promise<void> {
  const runtime = await code(hevm, FACTS.p256Verifier);
  const current = await code(ely, FACTS.p256Precompile);
  if (current === runtime) console.log('skip: P-256 verifier code at 0x100');
  else {
    await rpc(ely, 'anvil_setCode', [FACTS.p256Precompile, runtime]);
    console.log(
      `P-256 verifier code (${(runtime.length - 2) / 2} B, keccak ${keccak256(runtime)}) set at 0x100`,
    );
  }
  // Vectors: a fresh key each run, so nothing secret-shaped is stored.
  const priv = p256.utils.randomPrivateKey();
  const pub = p256.getPublicKey(priv, false);
  const x = Buffer.from(pub.slice(1, 33)).toString('hex');
  const y = Buffer.from(pub.slice(33, 65)).toString('hex');
  const msg = new Uint8Array(createHash('sha256').update(`hyvra fork p256 ${Date.now()}`).digest());
  const sig = p256.sign(msg, priv, { lowS: true, prehash: false });
  const h = Buffer.from(msg).toString('hex');
  const valid = `${h}${hex32(sig.r)}${hex32(sig.s)}${x}${y}`;
  const badHash = `${(BigInt(`0x${h}`) ^ 1n).toString(16).padStart(64, '0')}${hex32(sig.r)}${hex32(sig.s)}${x}${y}`;
  const highS = `${h}${hex32(sig.r)}${hex32(N - sig.s)}${x}${y}`;
  const ok = await p256Call(valid);
  const bad = await p256Call(badHash);
  const high = await p256Call(highS);
  console.log(`P-256 vectors: valid=${ok} invalid=${bad} high-s=${high}`);
  if (!ok || bad) throw new Error('P-256 shim failed its vectors');
  if (!high)
    throw new Error('P-256 shim refused high s: the live precompile accepts it (chain-facts RIP-7212 row)');
}

await assertFork(ely, ELY_CHAIN);
await assertFork(hevm, HEVM_CHAIN);
await checkFacts();
await clearDelegations();
await shimArbSys();
await installP256();
markStep('prep', new Date().toISOString());
console.log('prep done');
