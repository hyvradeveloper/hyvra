import { describe, expect, test } from 'bun:test';
import { type Address, encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { loadConfig } from '../../config';
import { kernelPermissionAbi } from '../autoreload/install';
import { callShapeRefusal, opGasRefusal, type PolicyAddresses, SELECTORS } from './callPolicy';
import type { UnsignedUserOp } from './userop';

// SR-M1: the sponsor pays only for each purpose's call shapes on the deployment-record contracts.
const A = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}` as Address;
const addrs: PolicyAddresses = {
  usdc: A(0xa1),
  escrow: A(0xa2),
  distributor: A(0xa3),
  registry: A(0xa4),
  numbers: A(0xa5),
  kyberRouter: A(0xa6),
  khype: A(0xa7),
  splitter: A(0xa8),
  relayTargets: [A(0xa9)],
};
const SENDER = A(0x5e);
const op = { sender: SENDER } as const;
const opNew = { sender: SENDER, factory: A(0xf1) } as const;
const pad = (n = 64) => '00'.repeat(n);
const call = (to: Address, data: Hex, value = 0n) => ({ to, value, data });
const approve = (spender: Address) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, 10n] });
const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [A(0xbeef), 5n] });
const sel = (k: keyof typeof SELECTORS, n = 64): Hex => `${SELECTORS[k]}${pad(n)}` as Hex;

describe('SR-M1 call shapes', () => {
  test('reload: USDC approve to the escrow plus escrow.open; a deploying first op is fine', () => {
    const calls = [
      call(addrs.usdc as Address, approve(addrs.escrow as Address)),
      call(addrs.escrow as Address, sel('open', 96)),
    ];
    expect(callShapeRefusal('reload', calls, op, addrs)).toBeNull();
    expect(callShapeRefusal('reload', calls, opNew, addrs)).toBeNull();
  });

  test('reload: approve to another spender, open on another contract, or value is refused', () => {
    expect(callShapeRefusal('reload', [call(addrs.usdc as Address, approve(A(0xbad)))], op, addrs)).toBe(
      'call_shape',
    );
    expect(callShapeRefusal('reload', [call(A(0xbad), sel('open', 96))], op, addrs)).toBe('call_shape');
    expect(callShapeRefusal('reload', [call(addrs.escrow as Address, sel('open', 96), 1n)], op, addrs)).toBe(
      'call_shape',
    );
  });

  test('an arbitrary gas-burning call is sponsored under no purpose (the review scenario)', () => {
    const burn = [call(A(0xdead), `0x12345678${pad(32)}` as Hex)];
    for (const p of [
      'deploy',
      'reload',
      'refund',
      'claim',
      'link',
      'number',
      'pay',
      'withdraw',
      'fund',
      'autoreload_install',
    ])
      expect(callShapeRefusal(p, burn, op, addrs)).not.toBeNull();
    expect(callShapeRefusal('unknown', burn, op, addrs)).toBe('purpose');
  });

  test('shutdown exits stay sponsorable: withdraw (USDC transfer), refund, claim', () => {
    expect(callShapeRefusal('withdraw', [call(addrs.usdc as Address, transfer)], op, addrs)).toBeNull();
    expect(
      callShapeRefusal('refund', [call(addrs.escrow as Address, sel('refund', 32))], op, addrs),
    ).toBeNull();
    expect(
      callShapeRefusal('claim', [call(addrs.distributor as Address, sel('claimMany'))], op, addrs),
    ).toBeNull();
    expect(
      callShapeRefusal('claim', [call(addrs.distributor as Address, sel('claim'))], op, addrs),
    ).toBeNull();
    // a transfer of another token is not a USDC withdraw
    expect(callShapeRefusal('withdraw', [call(A(0xbad), transfer)], op, addrs)).toBe('call_shape');
  });

  test('link, number, pay, fund and auto-reload install shapes', () => {
    expect(callShapeRefusal('link', [call(addrs.registry as Address, sel('link'))], op, addrs)).toBeNull();
    expect(
      callShapeRefusal('link', [call(addrs.registry as Address, SELECTORS.unlink)], op, addrs),
    ).toBeNull();
    expect(
      callShapeRefusal('number', [call(addrs.numbers as Address, sel('register', 32))], op, addrs),
    ).toBeNull();
    expect(callShapeRefusal('pay', [call(addrs.usdc as Address, transfer)], op, addrs)).toBeNull();
    const fund = [
      call(addrs.khype as Address, approve(addrs.kyberRouter as Address)),
      call(addrs.kyberRouter as Address, sel('swap'), 7n),
      call(addrs.khype as Address, approve(addrs.kyberRouter as Address)),
    ];
    expect(callShapeRefusal('fund', fund, op, addrs)).toBeNull();
    const grant = encodeFunctionData({
      abi: kernelPermissionAbi,
      functionName: 'grantAccess',
      args: ['0x020000000000000000000000000000000000000000', '0xe9ae5c53', true],
    });
    const install = [call(SENDER, grant), call(addrs.usdc as Address, approve(addrs.escrow as Address))];
    expect(callShapeRefusal('autoreload_install', install, op, addrs)).toBeNull();
    // the same self-call on another account is refused
    expect(callShapeRefusal('autoreload_install', [call(A(0x77), grant)], op, addrs)).toBe('call_shape');
  });

  test('the local Kernel selectors match the install module', () => {
    const g = encodeFunctionData({
      abi: kernelPermissionAbi,
      functionName: 'grantAccess',
      args: ['0x020000000000000000000000000000000000000000', '0xe9ae5c53', true],
    });
    expect(g.slice(0, 10)).toBe(SELECTORS.grantAccess);
  });

  test('deploy is a single call with no value and no data, on an undeployed account only', () => {
    expect(callShapeRefusal('deploy', [call(SENDER, '0x')], opNew, addrs)).toBeNull();
    expect(callShapeRefusal('deploy', [call(A(0x1), '0x')], opNew, addrs)).toBeNull();
    expect(callShapeRefusal('deploy', [call(SENDER, '0x')], op, addrs)).toBe('deploy_shape');
    expect(callShapeRefusal('deploy', [call(A(0x1), '0x', 1n)], opNew, addrs)).toBe('deploy_shape');
    expect(callShapeRefusal('deploy', [call(A(0x1), '0x12345678')], opNew, addrs)).toBe('deploy_shape');
    expect(callShapeRefusal('deploy', [call(A(0x1), '0x'), call(A(0x1), '0x')], opNew, addrs)).toBe(
      'deploy_shape',
    );
  });

  test('batch size, calldata size and missing deployment addresses refuse sponsorship', () => {
    const t = call(addrs.usdc as Address, transfer);
    expect(callShapeRefusal('pay', [t, t, t, t, t], op, addrs)).toBe('call_count');
    expect(
      callShapeRefusal('pay', [call(addrs.usdc as Address, `${transfer}${pad(9000)}` as Hex)], op, addrs),
    ).toBe('calldata_size');
    expect(
      callShapeRefusal('claim', [call(A(0xa3), sel('claim'))], op, { ...addrs, distributor: undefined }),
    ).toBe('call_shape');
  });

  test('per-op gas cap counts every limit plus the paymaster allowance', () => {
    const o = {
      callGasLimit: 1_000_000n,
      verificationGasLimit: 1_000_000n,
      preVerificationGas: 800_000n,
    } as UnsignedUserOp;
    expect(opGasRefusal(o, 200_000n, 3_000_000)).toBeNull();
    expect(opGasRefusal(o, 200_001n, 3_000_000)).toBe('op_gas');
    expect(opGasRefusal({ ...o, callGasLimit: 100_000_000n }, 0n, 3_000_000)).toBe('op_gas');
  });
});

describe('SR-M1 sponsor config', () => {
  test('defaults are sane and nest: op <= account day <= day <= total', () => {
    const c = loadConfig({ BUNDLER_MODE: 'alto' }).config;
    expect(c.SPONSOR_MAX_OP_GAS).toBe(3_000_000);
    expect(c.SPONSOR_MAX_OP_USD_MICROS).toBe(250_000n);
    expect(c.SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS).toBe(1_000_000n);
  });

  test('caps that do not nest, a zero op cap, or a huge gas cap are refused', () => {
    expect(() => loadConfig({ BUNDLER_MODE: 'alto', SPONSOR_MAX_OP_USD_MICROS: '2000000' })).toThrow();
    expect(() => loadConfig({ BUNDLER_MODE: 'alto', SPONSOR_MAX_OP_USD_MICROS: '0' })).toThrow();
    expect(() =>
      loadConfig({ BUNDLER_MODE: 'alto', SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS: '30000000' }),
    ).toThrow();
    expect(() => loadConfig({ BUNDLER_MODE: 'alto', SPONSOR_MAX_OP_GAS: '100000000' })).toThrow();
  });
});

// Issue fee step 4: the server-only card_pay purpose (design 3 step 5, 4 step 3).
describe('card_pay call shapes', () => {
  const depositAbi = parseAbi([
    'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  ]);
  const dep = addrs.relayTargets?.[0] as Address;
  const deposit = (depositor: Address, token: Address) =>
    encodeFunctionData({
      abi: depositAbi,
      functionName: 'depositErc20',
      args: [depositor, token, 10n, `0x${'ab'.repeat(32)}`],
    });
  const toSplitter = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [addrs.splitter as Address, 5n],
  });

  test('card_pay sponsors only approve to the depository, the deposit from the sender in USDC, and the fee to the splitter', () => {
    const usdc = addrs.usdc as Address;
    const calls = [call(usdc, approve(dep)), call(dep, deposit(SENDER, usdc)), call(usdc, toSplitter)];
    expect(callShapeRefusal('card_pay', calls, op, addrs)).toBeNull();
    expect(callShapeRefusal('card_pay', calls.slice(0, 2), opNew, addrs)).toBeNull();
    // approve to anything else, a transfer anywhere but the splitter, value, or a deposit on another contract
    expect(callShapeRefusal('card_pay', [call(usdc, approve(addrs.escrow as Address))], op, addrs)).toBe(
      'call_shape',
    );
    expect(callShapeRefusal('card_pay', [call(usdc, transfer)], op, addrs)).toBe('call_shape');
    expect(callShapeRefusal('card_pay', [call(dep, deposit(SENDER, usdc), 1n)], op, addrs)).toBe(
      'call_shape',
    );
    expect(callShapeRefusal('card_pay', [call(A(0xbad), deposit(SENDER, usdc))], op, addrs)).toBe(
      'call_shape',
    );
    // position by position: exactly approve then deposit of the same amount, then at most one fee transfer
    const ap = call(usdc, approve(dep));
    const dp = call(dep, deposit(SENDER, usdc));
    const fe = call(usdc, toSplitter);
    for (const bad of [
      [ap, ap, ap, ap],
      [ap, dp, dp, fe],
      [dp, ap],
      [ap, dp, fe, fe],
      [ap, fe, dp],
      [ap],
      [call(usdc, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [dep, 11n] })), dp],
    ])
      expect(callShapeRefusal('card_pay', bad, op, addrs)).toBe('call_shape');
    // the shapes are card_pay's alone: no other purpose sponsors a Relay deposit
    expect(callShapeRefusal('pay', [call(dep, deposit(SENDER, usdc))], op, addrs)).toBe('call_shape');
    // no splitter or depository known: nothing is sponsored
    expect(
      callShapeRefusal('card_pay', [call(usdc, toSplitter)], op, { ...addrs, splitter: undefined }),
    ).toBe('call_shape');
    expect(callShapeRefusal('card_pay', [call(usdc, approve(dep))], op, { ...addrs, relayTargets: [] })).toBe(
      'call_shape',
    );
  });

  test('card_pay refuses a deposit with another depositor', () => {
    const usdc = addrs.usdc as Address;
    expect(callShapeRefusal('card_pay', [call(dep, deposit(A(0xbad), usdc))], op, addrs)).toBe('call_shape');
    // and a deposit of another token
    expect(callShapeRefusal('card_pay', [call(dep, deposit(SENDER, A(0xbad)))], op, addrs)).toBe(
      'call_shape',
    );
  });
});
