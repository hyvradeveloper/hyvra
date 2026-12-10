import {
  type Address,
  decodeFunctionData,
  erc20Abi,
  getAbiItem,
  type Hex,
  isAddressEqual,
  parseAbi,
  toFunctionSelector,
} from 'viem';
import { config } from '../../config';
import { contractAddresses } from '../../lib/contracts';
import {
  hyperAddressRegistryAbi,
  numberRegistryAbi,
  reloadEscrowAbi,
  rewardDistributorAbi,
} from '../../shared/abi';
import { KYBER_ROUTER } from '../runner/kyber';
import { KHYPE } from '../runner/pools';
import type { Call, UnsignedUserOp } from './userop';

/**
 * SR-M1 (deep review 2026-12-08): the sponsor pays only for the call shapes each purpose needs, on the exact Hyvra
 * contracts in the deployment record (the *_ADDRESS config written from it). Before this, `account.prepare` took any
 * target and any calldata under a client-chosen purpose, so one free account could spend the whole daily budget on
 * gas-heavy calls. An op that does not match its purpose is still built, unsponsored (the user pays gas in HYPE).
 * The shutdown exits stay sponsorable: `withdraw` (USDC.transfer out), `refund` (ReloadEscrow.refund), `claim`.
 */

// Kernel v3.3 self-calls used by the auto-reload install (same signatures as autoreload/install.ts; a local copy so
// this module does not import install.ts, which imports the accounts service).
const kernelAbi = parseAbi([
  'function installValidations(bytes21[] vIds, (uint32 nonce, address hook)[] configs, bytes[] validationData, bytes[] hookData) payable',
  'function grantAccess(bytes21 vId, bytes4 selector, bool allow) payable',
  'function uninstallValidation(bytes21 vId, bytes deinitData, bytes hookDeinitData) payable',
]);
const kyberSwapAbi = parseAbi([
  'struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }',
  'struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }',
  'function swap(SwapExecutionParams execution) payable returns (uint256 returnAmount, uint256 gasUsed)',
]);

/** Relay depository deposit (chain-facts F37, F38): the step a Relay quote's second call makes. */
const relayDepositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

// biome-ignore lint/suspicious/noExplicitAny: viem's getAbiItem over a union of ABIs
const sel = (abi: any, name: string): Hex => toFunctionSelector(getAbiItem({ abi, name }) as never);

export const SELECTORS = {
  approve: sel(erc20Abi, 'approve'),
  transfer: sel(erc20Abi, 'transfer'),
  open: sel(reloadEscrowAbi, 'open'),
  refund: sel(reloadEscrowAbi, 'refund'),
  claim: sel(rewardDistributorAbi, 'claim'),
  claimMany: sel(rewardDistributorAbi, 'claimMany'),
  link: sel(hyperAddressRegistryAbi, 'link'),
  unlink: sel(hyperAddressRegistryAbi, 'unlink'),
  register: sel(numberRegistryAbi, 'register'),
  installValidations: sel(kernelAbi, 'installValidations'),
  grantAccess: sel(kernelAbi, 'grantAccess'),
  uninstallValidation: sel(kernelAbi, 'uninstallValidation'),
  swap: sel(kyberSwapAbi, 'swap'),
  depositErc20: sel(relayDepositoryAbi, 'depositErc20'),
} as const;

export type PolicyAddresses = {
  usdc?: Address;
  escrow?: Address;
  distributor?: Address;
  registry?: Address;
  numbers?: Address;
  kyberRouter?: Address;
  khype?: Address;
  splitter?: Address;
  /** RELAY_ALLOWED_TARGETS: the Relay depository addresses. */
  relayTargets?: Address[];
};

/** Test hook: where the allowlisted contracts live (default: the deployment record via config). */
export const callPolicyDeps = {
  addresses: (): PolicyAddresses => {
    const c = contractAddresses();
    return {
      usdc: config.USDC_ADDRESS as Address,
      escrow: c.escrow,
      distributor: c.distributor,
      registry: c.registry,
      numbers: c.numbers,
      kyberRouter: KYBER_ROUTER,
      khype: KHYPE,
      splitter: c.splitter,
      relayTargets: config.RELAY_ALLOWED_TARGETS as Address[],
    };
  },
};

type Ctx = { sender: Address; a: PolicyAddresses };
/** One allowed call: target key ('self' = the sending account), selector, optional argument check, value allowed. */
type Shape = {
  /** 'relay' = any RELAY_ALLOWED_TARGETS address. */
  to: Exclude<keyof PolicyAddresses, 'relayTargets'> | 'self' | 'relay';
  selector: keyof typeof SELECTORS;
  args?: (data: Hex, ctx: Ctx) => boolean;
  value?: boolean;
};

const same = (x: Address | undefined, y: Address | undefined): boolean => !!x && !!y && isAddressEqual(x, y);
/** ERC-20 approve whose spender is the named contract. */
const approveTo =
  (spender: Exclude<keyof PolicyAddresses, 'relayTargets'>) =>
  (data: Hex, ctx: Ctx): boolean => {
    try {
      const d = decodeFunctionData({ abi: erc20Abi, data });
      return d.functionName === 'approve' && same(d.args[0] as Address, ctx.a[spender]);
    } catch {
      return false;
    }
  };

const inRelay = (x: Address, ctx: Ctx): boolean => (ctx.a.relayTargets ?? []).some((t) => same(x, t));
/** ERC-20 approve whose spender is a Relay depository. */
const approveToRelay = (data: Hex, ctx: Ctx): boolean => {
  try {
    const d = decodeFunctionData({ abi: erc20Abi, data });
    return d.functionName === 'approve' && inRelay(d.args[0] as Address, ctx);
  } catch {
    return false;
  }
};
/** Relay deposit of USDC, deposited by the sending account itself (refunds go to the depositor). */
const depositFromSender = (data: Hex, ctx: Ctx): boolean => {
  try {
    const d = decodeFunctionData({ abi: relayDepositoryAbi, data });
    return same(d.args[0], ctx.sender) && same(d.args[1], ctx.a.usdc);
  } catch {
    return false;
  }
};
/** ERC-20 transfer to FeeSplitter only (the Hyvra fee on a direct top-up). */
const transferToSplitter = (data: Hex, ctx: Ctx): boolean => {
  try {
    const d = decodeFunctionData({ abi: erc20Abi, data });
    return d.functionName === 'transfer' && same(d.args[0] as Address, ctx.a.splitter);
  } catch {
    return false;
  }
};

/**
 * Issue fee design 3-4: `card_pay` is server only (never in the purposes a client may name, see SPONSOR_PURPOSES):
 * card.payBuild builds it from a checked Relay quote. No value on any call.
 */
const CARD_PAY_SHAPES: readonly Shape[] = [
  { to: 'usdc', selector: 'approve', args: approveToRelay },
  { to: 'relay', selector: 'depositErc20', args: depositFromSender },
  { to: 'usdc', selector: 'transfer', args: transferToSplitter },
];

const PURPOSE_SHAPES: Record<string, readonly Shape[]> = {
  card_pay: CARD_PAY_SHAPES,
  reload: [
    { to: 'usdc', selector: 'approve', args: approveTo('escrow') },
    { to: 'escrow', selector: 'open' },
  ],
  refund: [{ to: 'escrow', selector: 'refund' }],
  claim: [
    { to: 'distributor', selector: 'claim' },
    { to: 'distributor', selector: 'claimMany' },
  ],
  link: [
    { to: 'registry', selector: 'link' },
    { to: 'registry', selector: 'unlink' },
  ],
  number: [{ to: 'numbers', selector: 'register' }],
  pay: [{ to: 'usdc', selector: 'transfer' }],
  withdraw: [{ to: 'usdc', selector: 'transfer' }],
  autoreload_install: [
    { to: 'self', selector: 'uninstallValidation' },
    { to: 'self', selector: 'installValidations' },
    { to: 'self', selector: 'grantAccess' },
    { to: 'usdc', selector: 'approve', args: approveTo('escrow') },
  ],
  fund: [
    { to: 'khype', selector: 'approve', args: approveTo('kyberRouter') },
    { to: 'kyberRouter', selector: 'swap', value: true },
  ],
};

/** Most calls in one sponsored batch (the longest server-built batch is the auto-reload install: 4). */
export const MAX_SPONSORED_CALLS = 4;
/** Calldata bound per sponsored call (bytes): a Kyber swap is the largest, a few KB; this bounds preVerificationGas. */
export const MAX_SPONSORED_CALLDATA_BYTES = 8_192;

function matches(call: Call, shape: Shape, ctx: Ctx): boolean {
  if (shape.to === 'relay') {
    if (!inRelay(call.to, ctx)) return false;
  } else if (!same(call.to, shape.to === 'self' ? ctx.sender : ctx.a[shape.to])) return false;
  if (call.data.slice(0, 10).toLowerCase() !== SELECTORS[shape.selector]) return false;
  if (call.value !== 0n && !shape.value) return false;
  return shape.args ? shape.args(call.data, ctx) : true;
}

/**
 * card_pay position by position: exactly [approve(depository, X), depositErc20(sender, USDC, X, id) on that same
 * depository] and at most one [transfer(splitter)] last. No repeats, no other order, approve equal to the deposit.
 */
function cardPayRefusal(calls: readonly Call[], ctx: Ctx): string | null {
  const [approve, deposit, fee] = CARD_PAY_SHAPES as [Shape, Shape, Shape];
  if (calls.length !== 2 && calls.length !== 3) return 'call_shape';
  const [a, d, f] = calls as [Call, Call, Call | undefined];
  if (!matches(a, approve, ctx) || !matches(d, deposit, ctx)) return 'call_shape';
  if (f && !matches(f, fee, ctx)) return 'call_shape';
  // approve(address spender, uint256 amount); depositErc20(address, address, uint256 amount, bytes32)
  const word = (data: Hex, i: number) => data.slice(10 + 64 * i, 10 + 64 * (i + 1)).toLowerCase();
  if (BigInt(`0x${word(a.data, 0)}`) !== BigInt(d.to)) return 'call_shape';
  if (word(a.data, 1) !== word(d.data, 2)) return 'call_shape';
  return null;
}

/**
 * null when the sponsor may pay for these calls under `purpose`, else a short reason (logged, never shown).
 * `deploy` is only the first op of a counterfactual account (initCode set) with a single call carrying no value and
 * no data (any target: the op exists to deploy the account; its gas is still capped by SPONSOR_MAX_OP_GAS); any other
 * purpose may also carry initCode (a first reload deploys the account).
 */
export function callShapeRefusal(
  purpose: string,
  calls: readonly Call[],
  op: Pick<UnsignedUserOp, 'sender' | 'factory'>,
  a: PolicyAddresses = callPolicyDeps.addresses(),
): string | null {
  if (calls.length === 0 || calls.length > MAX_SPONSORED_CALLS) return 'call_count';
  if (calls.some((c) => (c.data.length - 2) / 2 > MAX_SPONSORED_CALLDATA_BYTES)) return 'calldata_size';
  const ctx: Ctx = { sender: op.sender, a };
  if (purpose === 'deploy') {
    const c = calls[0];
    return op.factory && calls.length === 1 && c && c.value === 0n && c.data === '0x' ? null : 'deploy_shape';
  }
  if (purpose === 'card_pay') return cardPayRefusal(calls, ctx);
  const shapes = PURPOSE_SHAPES[purpose];
  if (!shapes) return 'purpose';
  return calls.every((c) => shapes.some((s) => matches(c, s, ctx))) ? null : 'call_shape';
}

/** Total gas a sponsored op may reserve (all limits plus the paymaster allowance) under SPONSOR_MAX_OP_GAS. */
export function opGasRefusal(
  op: UnsignedUserOp,
  paymasterGas: bigint,
  maxGas = config.SPONSOR_MAX_OP_GAS,
): string | null {
  const gas = op.callGasLimit + op.verificationGasLimit + op.preVerificationGas + paymasterGas;
  return gas > BigInt(maxGas) ? 'op_gas' : null;
}
