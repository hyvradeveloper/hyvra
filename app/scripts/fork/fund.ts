/**
 * Todo 20a: funds addresses on the Elysium fork. HYPE through anvil_setBalance; USDC by impersonating the largest real
 * holders without code (read from recent Transfer logs), never by storage writes. Idempotent: an address already at
 * the target prints "skip" and is left alone.
 *   bun run scripts/fork/fund.ts [--hype <HYPE>] [--usdc <USDC>] <address...>
 */
import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  isAddress,
  parseUnits,
  toEventSelector,
} from 'viem';
import { assertFork, ELY_CHAIN, elyUrl, FACTS, markStep, rpc, stepDone, toHex } from './lib';

const ely = elyUrl();
const TRANSFER = toEventSelector('Transfer(address,address,uint256)');

async function usdcBalance(a: string): Promise<bigint> {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [a as Address] });
  return BigInt(await rpc<Hex>(ely, 'eth_call', [{ to: FACTS.usdc, data }, 'latest']));
}

/** Recent USDC recipients with no contract code (an EIP-7702 delegation, 23 B starting 0xef0100, counts as EOA). */
async function holders(): Promise<Address[]> {
  const cached = stepDone('usdc-holders');
  if (cached) return JSON.parse(cached) as Address[];
  const head = Number(await rpc<Hex>(ely, 'eth_blockNumber'));
  const seen = new Set<string>();
  let chunk = 5000;
  // F32: about 0.106 s per block, so 200,000 blocks is about 6 h of transfers.
  for (let to = head; to > head - 200_000 && seen.size < 400; ) {
    const from = Math.max(0, to - chunk + 1);
    try {
      const logs = await rpc<{ topics: Hex[] }[]>(ely, 'eth_getLogs', [
        {
          address: FACTS.usdc,
          topics: [TRANSFER],
          fromBlock: toHex(BigInt(from)),
          toBlock: toHex(BigInt(to)),
        },
      ]);
      for (const l of logs) if (l.topics[2]) seen.add(`0x${l.topics[2].slice(26)}`);
      to = from - 1;
    } catch (err) {
      if (chunk <= 250) throw err;
      chunk = Math.floor(chunk / 2);
    }
  }
  const rows: { a: Address; b: bigint }[] = [];
  for (const a of seen) {
    const c = await rpc<Hex>(ely, 'eth_getCode', [a, 'latest']);
    if (c.length > 2 && !(c.length === 48 && c.startsWith('0xef0100'))) continue;
    const b = await usdcBalance(a);
    if (b > 0n) rows.push({ a: a as Address, b });
  }
  rows.sort((x, y) => (y.b > x.b ? 1 : y.b < x.b ? -1 : 0));
  const top = rows.slice(0, 10).map((r) => r.a);
  if (top.length === 0) throw new Error('no USDC holder without code found in recent Transfer logs');
  console.log(
    `USDC holders: ${rows
      .slice(0, 3)
      .map((r) => `${r.a}=${Number(r.b) / 1e6}`)
      .join(', ')}`,
  );
  markStep('usdc-holders', JSON.stringify(top));
  return top;
}

async function sendUsdc(from: Address, to: Address, amount: bigint): Promise<void> {
  await rpc(ely, 'anvil_impersonateAccount', [from]);
  try {
    const bal = BigInt(await rpc<Hex>(ely, 'eth_getBalance', [from, 'latest']));
    if (bal < 10n ** 18n) await rpc(ely, 'anvil_setBalance', [from, toHex(10n ** 18n)]);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
    const hash = await rpc<Hex>(ely, 'eth_sendTransaction', [{ from, to: FACTS.usdc, data }]);
    for (let i = 0; i < 60; i++) {
      const r = await rpc<{ status: Hex } | null>(ely, 'eth_getTransactionReceipt', [hash]);
      if (r) {
        if (r.status !== '0x1') throw new Error(`USDC transfer ${hash} reverted`);
        return;
      }
      await Bun.sleep(500);
    }
    throw new Error(`USDC transfer ${hash} not mined`);
  } finally {
    await rpc(ely, 'anvil_stopImpersonatingAccount', [from]);
  }
}

export async function fund(addrs: Address[], hype: bigint, usdc: bigint): Promise<void> {
  await assertFork(ely, ELY_CHAIN);
  for (const a of addrs) {
    const bal = BigInt(await rpc<Hex>(ely, 'eth_getBalance', [a, 'latest']));
    // a wallet that spent some gas (Alto's utility wallet) is not topped up again: reruns change no state
    if (bal * 10n >= hype) console.log(`skip: ${a} has ${bal / 10n ** 18n} HYPE`);
    else {
      await rpc(ely, 'anvil_setBalance', [a, toHex(hype)]);
      console.log(`${a}: HYPE set to ${hype / 10n ** 18n}`);
    }
    let have = await usdcBalance(a);
    if (have >= usdc) {
      console.log(`skip: ${a} has ${Number(have) / 1e6} USDC`);
      continue;
    }
    for (const h of await holders()) {
      if (have >= usdc) break;
      if (h.toLowerCase() === a.toLowerCase()) continue;
      const hb = await usdcBalance(h);
      const need = usdc - have;
      // biome-ignore lint/complexity/useMathMinMax: bigint (Math.min takes numbers)
      const amt = need < hb ? need : hb;
      if (amt <= 0n) continue;
      await sendUsdc(h, a, amt);
      have += amt;
    }
    if (have < usdc) throw new Error(`could not fund ${a} to ${usdc} USDC micros from real holders`);
    console.log(`${a}: USDC ${Number(have) / 1e6}`);
  }
}

export async function main(args: string[]): Promise<void> {
  let hype = parseUnits('1000', 18);
  let usdc = parseUnits('10000', 6);
  const addrs: Address[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === '--hype') hype = parseUnits(args[++i] ?? '0', 18);
    else if (a === '--usdc') usdc = parseUnits(args[++i] ?? '0', 6);
    else if (isAddress(a)) addrs.push(a);
    else throw new Error(`bad argument ${a}`);
  }
  if (addrs.length === 0) throw new Error('usage: fund.ts [--hype n] [--usdc n] <address...>');
  await fund(addrs, hype, usdc);
}

if (import.meta.main) await main(process.argv.slice(2));
