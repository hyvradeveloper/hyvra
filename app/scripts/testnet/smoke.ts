/**
 * Todo 22: the testnet smoke run on Elysium 99801 (no warps, real timers). Each step signs with a hyvra-testnet-*
 * keystore through cast (password typed once at a hidden prompt, kept in a chmod-600 temp file, deleted at the end),
 * asserts `cast chain-id` == 99801 before every send (R8), and records tx hash and gas in ~/.hyvra/testnet-run.
 *   bun run scripts/testnet/smoke.ts [--resume]      (from backend/; HYVRA_TESTNET_RPC=http://127.0.0.1:<port> = fork)
 * Steps: record (non-empty, code at every address) -> mint mock USDC to the user -> filler binds a card -> user
 * approves and opens a reload -> filler fills it -> keeper runs FeeSplitter.split() (the non-dry-run crank check).
 * The user is the deployer key (test money only). --resume skips the steps already "ok" in the state file.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertChain,
  CHAIN,
  cast,
  KEYSTORES,
  loadState,
  type Row,
  RPC,
  recordPath,
  role,
  STATE,
  type State,
  saveState,
} from './lib';

type DeployRecord = {
  chainId: number;
  phase1: { addresses: Record<string, string>; args: Record<string, string> };
};

function askPassword(dir: string): string {
  const file = join(dir, 'p');
  const r = spawnSync(
    '/bin/bash',
    [
      '-c',
      'printf "Password for the hyvra-testnet-* keystores (hidden): " >&2; IFS= read -r -s p; printf "\\n" >&2; umask 077; printf %s "$p" > "$1"',
      '_',
      file,
    ],
    { stdio: ['inherit', 'inherit', 'inherit'] },
  );
  if (r.status !== 0 || !existsSync(file) || readFileSync(file, 'utf8') === '')
    throw new Error('no password');
  return file;
}

export async function main(argv: string[]): Promise<number> {
  assertChain();
  const resume = argv.includes('--resume');
  const rec = JSON.parse(readFileSync(recordPath(), 'utf8')) as DeployRecord;
  const a = rec.phase1.addresses;
  const usdc = rec.phase1.args.usdc as string;
  const prev = resume ? loadState() : null;
  const state: State = prev ?? { chainId: CHAIN, rpc: RPC, record: recordPath(), rows: [] };
  const done = new Set(state.rows.filter((r) => r.status === 'ok').map((r) => r.step));
  const user = role('DEPLOYER');
  const dir = mkdtempSync(join(tmpdir(), 'hyvra-smoke-'));
  let pw = '';
  const send = (signer: string, to: string, sig: string, args: string[]): { tx: string; gas: number } => {
    assertChain(); // R8: before every send
    const out = cast([
      'send',
      to,
      sig,
      ...args,
      '--rpc-url',
      RPC,
      '--keystore',
      join(KEYSTORES, `hyvra-testnet-${signer}`),
      '--password-file',
      pw,
      '--json',
    ]);
    const j = JSON.parse(out) as { transactionHash: string; gasUsed: string; status: string };
    if (j.status !== '0x1') throw new Error(`${sig} reverted (${j.transactionHash})`);
    return { tx: j.transactionHash, gas: Number(BigInt(j.gasUsed)) };
  };
  const step = (name: string, fn: () => Omit<Row, 'step' | 'status' | 'at'>) => {
    if (done.has(name)) {
      console.log(`skip: ${name} (done earlier)`);
      return;
    }
    const at = new Date().toISOString();
    try {
      const r = fn();
      state.rows = state.rows.filter((x) => x.step !== name).concat({ step: name, status: 'ok', at, ...r });
      console.log(`ok: ${name}${r.tx ? ` ${r.tx} gas ${r.gas}` : ''}${r.note ? ` (${r.note})` : ''}`);
    } catch (e) {
      state.rows = state.rows
        .filter((x) => x.step !== name)
        .concat({ step: name, status: 'fail', at, note: String(e) });
      saveState(state);
      throw e;
    }
    saveState(state);
  };
  try {
    step('record', () => {
      const keys = Object.keys(a);
      if (keys.length !== 8) throw new Error(`record has ${keys.length} phase-1 addresses, expected 8`);
      for (const k of keys)
        if (cast(['codesize', a[k] as string, '--rpc-url', RPC]) === '0') throw new Error(`no code at ${k}`);
      return { note: `${keys.length} contracts with code` };
    });
    const SENDS = [
      'mint mock USDC',
      'bind card',
      'approve',
      'open reload',
      'fill reload',
      'crank FeeSplitter.split',
    ];
    if (SENDS.some((n) => !done.has(n))) pw = askPassword(dir);
    const amount = '5000000'; // 5 test USDC (6 decimals)
    const [, total] = cast([
      'call',
      a.reloadEscrow as string,
      'quote(uint256)(uint256,uint256)',
      amount,
      '--rpc-url',
      RPC,
    ])
      .split('\n')
      .map((s) => s.split(' ')[0] as string);
    const tag = state.tag ?? `${Date.now()}:${user}`;
    state.tag = tag;
    const cardRef = cast(['keccak', `hyvra-smoke-card:${tag}`]);
    const orderRef = cast(['keccak', `hyvra-smoke-order:${tag}`]);
    step('mint mock USDC', () => send('deployer', usdc, 'mint(address,uint256)', [user, total as string]));
    step('bind card', () =>
      send('filler', a.reloadEscrow as string, 'bindCard(bytes32,address)', [cardRef, user]),
    );
    step('approve', () =>
      send('deployer', usdc, 'approve(address,uint256)', [a.reloadEscrow as string, total as string]),
    );
    step('open reload', () =>
      send('deployer', a.reloadEscrow as string, 'open(bytes32,uint256,bytes32)', [
        cardRef,
        amount,
        orderRef,
      ]),
    );
    step('fill reload', () => {
      const id =
        BigInt(
          cast(['call', a.reloadEscrow as string, 'nextId()(uint256)', '--rpc-url', RPC]).split(
            ' ',
          )[0] as string,
        ) - 1n;
      return send('filler', a.reloadEscrow as string, 'fill(uint256,bytes32)', [
        id.toString(),
        cast(['keccak', `provider:${tag}`]),
      ]);
    });
    step('crank FeeSplitter.split', () => {
      const bal = cast([
        'call',
        usdc,
        'balanceOf(address)(uint256)',
        a.feeSplitter as string,
        '--rpc-url',
        RPC,
      ]).split(' ')[0];
      if (bal === '0') throw new Error('crank check: FeeSplitter holds no fee to split');
      return { ...send('keeper', a.feeSplitter as string, 'split()', []), note: `split ${bal} USDC units` };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const ok = state.rows.filter((r) => r.status === 'ok').length;
  console.log(`smoke: ${ok} of ${state.rows.length} steps ok on chain ${CHAIN} (state ${STATE})`);
  return ok === state.rows.length ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
