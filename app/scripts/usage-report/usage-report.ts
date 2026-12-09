/**
 * Real-user count from the CHAIN plus the API access log (crypto-token-utility #1, #11; crypto-usage-report).
 * Reads only: eth_chainId, eth_blockNumber, eth_getLogs and local files. It never signs, sends or writes anything.
 *
 * Users = distinct accounts in user-facing events since the start block, our own wallets taken out:
 *   NumberRegistered (account created), Opened (reload), Staked (stake), Claimed (cashback claimed),
 *   Linked (HyperCore address linked), PolicyInstalled (auto-reload on).
 * Holders of $HYVR are NOT users and are not counted here; the indexer DB is not read (the chain is the source).
 *
 *   bun run scripts/usage-report/usage-report.ts --rpc <url> --deployment app/deployments/99901.json \
 *     [--exclude ~/.config/hyvra/usage-exclude.json] [--from-block N] [--to-block N] [--chunk 10000] \
 *     [--access-log /var/log/caddy/hyvra-api.log[,more.gz]] [--since 2026-12-14T15:00:00Z] [--json] [--full]
 *   Addresses may be given instead of (or over) the record: --number-registry --escrow --staking --distributor
 *   --hyper-registry --autoreload.
 *
 * The exclusion file is PRIVATE (never committed): {"wallets": ["0x..."], "ips": ["1.2.3.4", "2001:db8::1"]}.
 * Example shape: usage-exclude.example.json. Loopback is always excluded.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { type AbiEvent, type Address, createPublicClient, getAddress, http } from 'viem';
import {
  autoReloadPolicyAbi,
  hyperAddressRegistryAbi,
  hyvrStakingAbi,
  numberRegistryAbi,
  reloadEscrowAbi,
  rewardDistributorAbi,
} from '../../src/shared/abi';

/** Event ABIs come from the generated contract ABIs (app/src/shared/abi), so a renamed event fails loudly here. */
function ev(abi: readonly unknown[], name: string): AbiEvent {
  const e = (abi as AbiEvent[]).find((x) => x.type === 'event' && x.name === name);
  if (!e) throw new Error(`event ${name} missing from the generated ABI`);
  return e;
}
export const EVENTS = {
  accountCreated: ev(numberRegistryAbi, 'NumberRegistered'),
  reload: ev(reloadEscrowAbi, 'Opened'),
  stake: ev(hyvrStakingAbi, 'Staked'),
  claim: ev(rewardDistributorAbi, 'Claimed'),
  hyperLink: ev(hyperAddressRegistryAbi, 'Linked'),
  autoReload: ev(autoReloadPolicyAbi, 'PolicyInstalled'),
} as const;
export type Kind = keyof typeof EVENTS;

/** Which contract emits which event; the record's phase1/phase2 address keys (app/deployments/<chainId>.json). */
export const SOURCES: Record<Kind, { flag: string; names: string[] }> = {
  accountCreated: { flag: 'number-registry', names: ['numberRegistry'] },
  reload: { flag: 'escrow', names: ['reloadEscrow'] },
  stake: { flag: 'staking', names: ['hyvrStaking'] },
  claim: { flag: 'distributor', names: ['rewardDistributor'] },
  hyperLink: { flag: 'hyper-registry', names: ['hyperAddressRegistry'] },
  autoReload: { flag: 'autoreload', names: ['autoReloadPolicy'] },
};

export type Hit = { kind: Kind; account: Address; block: bigint; tx: string };
export type Exclude = { wallets: Set<string>; ips: Set<string> };

export type ChainCounts = {
  perKind: Record<Kind, { events: number; accounts: number; excludedEvents: number }>;
  users: string[];
  excludedAccounts: string[];
  firstSeen: Record<string, bigint>;
};

/** Pure: counts from decoded hits. An account is a user if any user-facing event names it and it is not ours. */
export function countChain(hits: Hit[], ex: Exclude): ChainCounts {
  const perKind = Object.fromEntries(
    (Object.keys(EVENTS) as Kind[]).map((k) => [k, { events: 0, accounts: 0, excludedEvents: 0 }]),
  ) as ChainCounts['perKind'];
  const byKind = new Map<Kind, Set<string>>();
  const users = new Set<string>();
  const excluded = new Set<string>();
  const firstSeen: Record<string, bigint> = {};
  for (const h of hits) {
    const a = h.account.toLowerCase();
    if (ex.wallets.has(a)) {
      perKind[h.kind].excludedEvents++;
      excluded.add(a);
      continue;
    }
    perKind[h.kind].events++;
    let s = byKind.get(h.kind);
    if (!s) {
      s = new Set();
      byKind.set(h.kind, s);
    }
    s.add(a);
    users.add(a);
    if (firstSeen[a] === undefined || h.block < (firstSeen[a] as bigint)) firstSeen[a] = h.block;
  }
  for (const [k, s] of byKind) perKind[k].accounts = s.size;
  return { perKind, users: [...users].sort(), excludedAccounts: [...excluded].sort(), firstSeen };
}

export type LogCounts = {
  lines: number;
  parsed: number;
  requests: number;
  ips: number;
  excludedRequests: number;
  signIns: number;
  first: string | null;
  last: string | null;
  coverageNote: string | null;
  ipList: string[];
};

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Pure: Caddy JSON access-log lines (one object per line) to visitor counts, our own IPs and loopback left out. */
export function countAccessLog(text: string, ex: Exclude, since?: Date): LogCounts {
  const ips = new Set<string>();
  let lines = 0;
  let parsed = 0;
  let requests = 0;
  let excludedRequests = 0;
  let signIns = 0;
  let first: number | null = null;
  let last: number | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines++;
    let o: { ts?: number; request?: { client_ip?: string; remote_ip?: string; uri?: string } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    parsed++;
    const ts = typeof o.ts === 'number' ? o.ts : null;
    if (ts !== null) {
      first = first === null ? ts : Math.min(first, ts);
      last = last === null ? ts : Math.max(last, ts);
      if (since && ts * 1000 < since.getTime()) continue;
    }
    const ip = o.request?.client_ip ?? o.request?.remote_ip ?? '';
    if (!ip || LOOPBACK.has(ip) || ex.ips.has(ip.toLowerCase())) {
      excludedRequests++;
      continue;
    }
    requests++;
    ips.add(ip.toLowerCase());
    if (/\/(trpc\/)?auth\.(verify|login|signIn)/i.test(o.request?.uri ?? '')) signIns++;
  }
  const iso = (t: number | null) => (t === null ? null : new Date(t * 1000).toISOString());
  const coverageNote =
    since && first !== null && first * 1000 > since.getTime()
      ? `log starts ${iso(first)}, after --since: older requests rotated away (Caddy keeps 5 x 20 MiB)`
      : null;
  return {
    lines,
    parsed,
    requests,
    ips: ips.size,
    excludedRequests,
    signIns,
    first: iso(first),
    last: iso(last),
    coverageNote,
    ipList: [...ips].sort(),
  };
}

export function loadExclude(path: string | null): Exclude & { source: string } {
  if (!path || !existsSync(path))
    return { wallets: new Set(), ips: new Set(), source: `none (${path ?? 'no path'} missing)` };
  const j = JSON.parse(readFileSync(path, 'utf8')) as { wallets?: string[]; ips?: string[] };
  return {
    wallets: new Set((j.wallets ?? []).map((w) => getAddress(w).toLowerCase())),
    ips: new Set((j.ips ?? []).map((i) => i.trim().toLowerCase())),
    source: path,
  };
}

const short = (s: string, full: boolean) => (full || s.length < 14 ? s : `${s.slice(0, 6)}...${s.slice(-4)}`);

type Args = Record<string, string | true>;
function parseArgs(argv: string[]): Args {
  const a: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i] as string;
    if (!k.startsWith('--')) throw new Error(`unexpected argument ${k}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) a[k.slice(2)] = true;
    else {
      a[k.slice(2)] = v;
      i++;
    }
  }
  return a;
}

/** Addresses per kind from the deployment record, overridden by flags. Kinds without an address are reported as such. */
export function resolveAddresses(args: Args): {
  addr: Partial<Record<Kind, Address>>;
  deployBlock: bigint | null;
} {
  let rec: {
    deployBlock?: number;
    phase1?: { addresses?: Record<string, string> };
    phase2?: { addresses?: Record<string, string> } | null;
  } = {};
  if (typeof args.deployment === 'string') rec = JSON.parse(readFileSync(args.deployment, 'utf8'));
  const all = { ...(rec.phase1?.addresses ?? {}), ...(rec.phase2?.addresses ?? {}) };
  const addr: Partial<Record<Kind, Address>> = {};
  for (const k of Object.keys(SOURCES) as Kind[]) {
    const flag = args[SOURCES[k].flag];
    const fromRec = SOURCES[k].names.map((n) => all[n]).find(Boolean);
    const v = typeof flag === 'string' ? flag : fromRec;
    if (v) addr[k] = getAddress(v);
  }
  return { addr, deployBlock: rec.deployBlock !== undefined ? BigInt(rec.deployBlock) : null };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const full = args.full === true;
  const exPath =
    typeof args.exclude === 'string' ? args.exclude : `${homedir()}/.config/hyvra/usage-exclude.json`;
  const ex = loadExclude(exPath);
  const out: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    exclude: ex.source,
    excludedWallets: ex.wallets.size,
    excludedIps: ex.ips.size,
  };
  const lines: string[] = [];

  if (typeof args.rpc === 'string') {
    const client = createPublicClient({ transport: http(args.rpc) });
    const chainId = await client.getChainId();
    const { addr, deployBlock } = resolveAddresses(args);
    const head = await client.getBlockNumber();
    const from = typeof args['from-block'] === 'string' ? BigInt(args['from-block']) : (deployBlock ?? 0n);
    const to = typeof args['to-block'] === 'string' ? BigInt(args['to-block']) : head;
    const chunk = BigInt(typeof args.chunk === 'string' ? args.chunk : '10000');
    const hits: Hit[] = [];
    const missing: string[] = [];
    for (const k of Object.keys(EVENTS) as Kind[]) {
      const address = addr[k];
      if (!address) {
        missing.push(k);
        continue;
      }
      for (let b = from; b <= to; b += chunk) {
        let end = b + chunk - 1n;
        if (end > to) end = to;
        const logs = await client.getLogs({ address, event: EVENTS[k], fromBlock: b, toBlock: end });
        for (const l of logs) {
          const account = (l as unknown as { args: { account: Address } }).args.account;
          hits.push({ kind: k, account, block: l.blockNumber as bigint, tx: l.transactionHash as string });
        }
      }
    }
    const c = countChain(hits, ex);
    out.chain = {
      chainId,
      fromBlock: String(from),
      toBlock: String(to),
      missingSources: missing,
      ...c,
      firstSeen: Object.fromEntries(Object.entries(c.firstSeen).map(([a, b]) => [a, String(b)])),
    };
    lines.push(
      `Chain ${chainId}, blocks ${from} to ${to}${missing.length ? ` (no address for: ${missing.join(', ')})` : ''}`,
    );
    lines.push(
      `Real users on chain: ${c.users.length} (our own wallets excluded: ${c.excludedAccounts.length} seen)`,
    );
    for (const [k, v] of Object.entries(c.perKind)) {
      lines.push(
        `  ${k}: ${v.events} events by ${v.accounts} accounts (+${v.excludedEvents} ours, left out)`,
      );
    }
    if (c.users.length) lines.push(`  users: ${c.users.map((u) => short(u, full)).join(', ')}`);
  } else lines.push('Chain: unknown (no --rpc given)');

  if (typeof args['access-log'] === 'string') {
    const since = typeof args.since === 'string' ? new Date(args.since) : undefined;
    let text = '';
    for (const p of args['access-log'].split(',')) {
      if (!existsSync(p)) {
        lines.push(`Access log ${p}: missing`);
        continue;
      }
      const buf = readFileSync(p);
      text += `${(p.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8')}\n`;
    }
    const l = countAccessLog(text, ex, since);
    out.accessLog = { ...l, ipList: full ? l.ipList : l.ipList.map((i) => short(i, false)) };
    lines.push(
      `API visitors: about ${l.ips} distinct IPs, ${l.requests} requests, ${l.signIns} sign-ins (${l.excludedRequests} requests ours or loopback, left out)`,
    );
    lines.push(
      `  log covers ${l.first ?? '?'} to ${l.last ?? '?'}${l.coverageNote ? `; ${l.coverageNote}` : ''}`,
    );
  } else lines.push('API visitors: unknown (no --access-log given)');

  console.log(args.json === true ? JSON.stringify(out, null, 2) : lines.join('\n'));
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  });
}
