/**
 * Todo 20b: shared context for the fork exercise (scripts/fork/exercise.ts). Every row is one named check from todo 20;
 * the row name is the test name. Role holders are driven by anvil impersonation (no key is read or printed); fresh
 * users are random addresses, also impersonated. Fork only: assertFork refuses anything but the local 31337 anvil.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Abi,
  type Address,
  createPublicClient,
  decodeErrorResult,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  keccak256,
  type PublicClient,
  toHex as vtoHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import {
  autoReloadPolicyAbi,
  feeSplitterAbi,
  hyperAddressRegistryAbi,
  numberRegistryAbi,
  reloadEscrowAbi,
  rewardDistributorAbi,
  rewardVaultAbi,
} from '../../../src/shared/abi';
import { assertFork, ELY_CHAIN, elyUrl, FACTS, FORK_DIR, readRecord, rpc, toHex } from '../lib';

export interface Row {
  area: string;
  name: string;
  kind: 'success' | 'expected-failure';
  tx?: Hex;
  gasUsed?: bigint;
  status: 'pass' | 'fail';
  revert?: string;
  apiView?: string;
  note?: string;
}

export const ALL_ABIS: Abi[] = [
  reloadEscrowAbi,
  rewardVaultAbi,
  rewardDistributorAbi,
  feeSplitterAbi,
  hyperAddressRegistryAbi,
  numberRegistryAbi,
  autoReloadPolicyAbi,
  erc20Abi,
] as unknown as Abi[];

export class Ctx {
  readonly url = elyUrl();
  readonly client: PublicClient;
  readonly rows: Row[] = [];
  readonly rec = readRecord();
  readonly a: Record<string, Address>;
  readonly args: Record<string, string | boolean>;
  constructor(readonly area: string) {
    this.client = createPublicClient({ transport: http(this.url) }) as PublicClient;
    this.a = this.rec.phase1.addresses;
    this.args = this.rec.phase1.args;
  }
  role(name: string): Address {
    return getAddress(this.args[name] as string);
  }

  static async ready(): Promise<void> {
    await assertFork(elyUrl(), ELY_CHAIN);
  }

  // ---------- rows ----------
  add(r: Omit<Row, 'area'>): Row {
    const row = { area: this.area, ...r };
    this.rows.push(row);
    const mark = row.status === 'pass' ? 'PASS' : 'FAIL';
    console.log(
      `${mark} ${this.area}/${row.name}${row.revert ? ` (${row.revert})` : ''}${row.note ? `: ${row.note}` : ''}`,
    );
    return row;
  }
  /** Runs a check; an exception becomes a failed row with the message. */
  async check(name: string, kind: Row['kind'], fn: () => Promise<Partial<Row> | undefined>): Promise<void> {
    try {
      const r = (await fn()) ?? {};
      this.add({ name, kind, status: r.status ?? 'pass', ...r });
    } catch (err) {
      const e = err as Error & { tx?: Hex };
      if (process.env.FORK_DEBUG) console.error(e.stack);
      this.add({ name, kind, status: 'fail', note: e.message.slice(0, 400), ...(e.tx ? { tx: e.tx } : {}) });
    }
  }
  save(): string {
    const dir = join(FORK_DIR, 'rows');
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${this.area}.json`);
    writeFileSync(
      p,
      JSON.stringify(this.rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
    );
    return p;
  }

  // ---------- chain ----------
  async now(): Promise<bigint> {
    return (await this.client.getBlock({ blockTag: 'latest' })).timestamp;
  }
  async day(): Promise<number> {
    return Number((await this.now()) / 86_400n);
  }
  async warp(seconds: bigint | number): Promise<void> {
    await rpc(this.url, 'evm_increaseTime', [Number(seconds)]);
    await rpc(this.url, 'evm_mine', []);
  }
  async snapshot(): Promise<Hex> {
    return rpc<Hex>(this.url, 'evm_snapshot', []);
  }
  async revertTo(id: Hex): Promise<void> {
    const ok = await rpc<boolean>(this.url, 'evm_revert', [id]);
    if (!ok) throw new Error(`evm_revert ${id} failed`);
  }
  async setHype(a: Address, wei: bigint): Promise<void> {
    await rpc(this.url, 'anvil_setBalance', [a, toHex(wei)]);
  }
  /** A fresh EOA with gas (address only; it is driven by impersonation). */
  async fresh(hype = 10n ** 18n): Promise<Address> {
    const a = privateKeyToAddress(generatePrivateKey());
    await this.setHype(a, hype);
    return a;
  }

  async receipt(hash: Hex): Promise<{ status: 'success' | 'reverted'; gasUsed: bigint }> {
    for (let i = 0; i < 240; i++) {
      const r = await rpc<{ status: Hex; gasUsed: Hex } | null>(this.url, 'eth_getTransactionReceipt', [
        hash,
      ]);
      if (r) return { status: r.status === '0x1' ? 'success' : 'reverted', gasUsed: BigInt(r.gasUsed) };
      await Bun.sleep(250);
    }
    throw new Error(`tx ${hash} not mined`);
  }

  /** Sends a raw tx from an impersonated address and waits for it. */
  async sendRaw(
    from: Address,
    to: Address,
    data: Hex,
    opts: { value?: bigint; gas?: bigint } = {},
  ): Promise<{ hash: Hex; status: 'success' | 'reverted'; gasUsed: bigint }> {
    await rpc(this.url, 'anvil_impersonateAccount', [from]);
    try {
      const tx: Record<string, string> = { from, to, data };
      if (opts.value) tx.value = toHex(opts.value);
      if (opts.gas) tx.gas = toHex(opts.gas);
      const hash = await rpc<Hex>(this.url, 'eth_sendTransaction', [tx]);
      return { hash, ...(await this.receipt(hash)) };
    } finally {
      await rpc(this.url, 'anvil_stopImpersonatingAccount', [from]);
    }
  }

  /** Calls a contract function as `from` and requires success. */
  async send(
    from: Address,
    to: Address,
    abi: Abi | readonly unknown[],
    functionName: string,
    args: readonly unknown[] = [],
    opts: { value?: bigint } = {},
  ): Promise<{ hash: Hex; gasUsed: bigint }> {
    const data = encodeFunctionData({ abi: abi as Abi, functionName, args } as never);
    const sim = await this.simulate(from, to, data, opts.value);
    if (sim) {
      const e = new Error(`${functionName} reverted: ${sim}`) as Error & { tx?: Hex };
      throw e;
    }
    const r = await this.sendRaw(from, to, data, { value: opts.value, gas: 3_000_000n });
    if (r.status !== 'success') {
      const e = new Error(`${functionName} tx reverted`) as Error & { tx?: Hex };
      e.tx = r.hash;
      throw e;
    }
    return { hash: r.hash, gasUsed: r.gasUsed };
  }

  /** eth_call as `from`; returns the decoded error name, or null when the call succeeds. */
  async simulate(from: Address, to: Address, data: Hex, value?: bigint): Promise<string | null> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ from, to, data, ...(value ? { value: toHex(value) } : {}) }, 'latest'],
      }),
    });
    const j = (await res.json()) as { error?: { message: string; data?: unknown } };
    if (!j.error) return null;
    return decodeRevert(j.error);
  }

  /**
   * Expects a revert with `errorName`: simulates (to read the error), then sends the same tx with a fixed gas limit so
   * the failing tx is on the fork, and checks it reverted. Returns row fields.
   */
  async expectRevert(
    errorName: string,
    from: Address,
    to: Address,
    abi: Abi | readonly unknown[],
    functionName: string,
    args: readonly unknown[] = [],
    opts: { value?: bigint } = {},
  ): Promise<Partial<Row>> {
    const data = encodeFunctionData({ abi: abi as Abi, functionName, args } as never);
    const got = await this.simulate(from, to, data, opts.value);
    const r = await this.sendRaw(from, to, data, { value: opts.value, gas: 1_500_000n });
    const ok = got === errorName && r.status === 'reverted';
    return {
      tx: r.hash,
      gasUsed: r.gasUsed,
      revert: got ?? 'none (call succeeded)',
      status: ok ? 'pass' : 'fail',
      ...(ok ? {} : { note: `expected ${errorName}, got ${got ?? 'success'} (tx ${r.status})` }),
    };
  }

  // ---------- tokens ----------
  async usdc(a: Address): Promise<bigint> {
    return this.client.readContract({
      address: FACTS.usdc,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [a],
    });
  }
  async approveUsdc(owner: Address, spender: Address, amount: bigint = 2n ** 255n): Promise<void> {
    await this.send(owner, FACTS.usdc, erc20Abi, 'approve', [spender, amount]);
  }
  async transferUsdc(from: Address, to: Address, amount: bigint): Promise<Hex> {
    return (await this.send(from, FACTS.usdc, erc20Abi, 'transfer', [to, amount])).hash;
  }
  async read<T = unknown>(
    address: Address,
    abi: Abi | readonly unknown[],
    functionName: string,
    args: readonly unknown[] = [],
  ): Promise<T> {
    return this.client.readContract({ address, abi: abi as Abi, functionName, args } as never) as Promise<T>;
  }
}

/** The bank: one fresh EOA funded from real USDC holders (fund.ts), then used to hand USDC to fresh users. */
let bankAddr: Address | undefined;
export async function bank(c: Ctx, usdcMicros: bigint): Promise<Address> {
  if (bankAddr && (await c.usdc(bankAddr)) >= usdcMicros) return bankAddr;
  const { fund } = await import('../fund');
  bankAddr ??= privateKeyToAddress(generatePrivateKey());
  await fund([bankAddr], 10n ** 21n, usdcMicros + (await c.usdc(bankAddr)));
  return bankAddr;
}

/** Decodes a revert from an eth_call error against every Hyvra ABI (and the standard Error/Panic). */
export function decodeRevert(err: { message: string; data?: unknown }): string {
  const raw = typeof err.data === 'string' ? err.data : (err.message.match(/0x[0-9a-fA-F]{8,}/)?.[0] ?? '');
  const data = raw as Hex;
  if (data.length >= 10) {
    for (const abi of ALL_ABIS) {
      try {
        const d = decodeErrorResult({ abi, data });
        return d.errorName === 'Error' ? `Error(${String(d.args?.[0])})` : d.errorName;
      } catch {
        // try the next ABI
      }
    }
    return `unknown ${data.slice(0, 10)}`;
  }
  return `revert (${err.message.slice(0, 120)})`;
}

export const ref = (s: string): Hex => keccak256(vtoHex(`${s}:${Date.now()}:${Math.random()}`));
export const USDC = (n: number | string): bigint => {
  const [w, f = ''] = String(n).split('.');
  return BigInt(w ?? '0') * 1_000_000n + BigInt(`${f}000000`.slice(0, 6));
};
