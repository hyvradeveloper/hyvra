/**
 * Todo 23 R10/R11: the static withdraw page's script. Source of web/public/withdraw/withdraw.js, built once with
 * `bun run withdraw:build` (bun build, browser target, one file, no outside hosts) and committed: the page itself has
 * no build step and runs with the API and worker stopped. It only talks to the public RPC, the bundler and (when the
 * sponsor is on) the paymaster named in ./config.json, plus the exported leaves in ./leaves/.
 *
 * Every transaction is a UserOp from the user's own Kernel account, signed by the passkey on this origin (the WebAuthn
 * rpId is the site's host, so this page is served from the same origin as the dashboard). Nothing moves funds without
 * that signature.
 */
import {
  type Address,
  bytesToHex,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  type Hex,
  hexToBytes,
  isAddress,
  getAddress,
  pad,
  parseAbi,
  parseAbiItem,
  toHex,
} from "viem";
import { entryPoint07Address, getUserOperationHash } from "viem/account-abstraction";

export type WithdrawConfig = {
  chainId: number;
  rpcUrl: string;
  bundlerUrl: string;
  /** pm_sponsorUserOperation endpoint; null when the sponsor is off (the user pays gas in HYPE). */
  paymasterUrl: string | null;
  usdc: Address;
  reloadEscrow: Address;
  rewardDistributor: Address;
  deployBlock: number;
  usePrecompile: boolean;
  fundRoutesUrl: string;
};

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);
const escrowAbi = parseAbi([
  "function refund(uint256 id)",
  "function orders(uint256 id) view returns ((address account, bytes32 cardRef, uint128 amount, uint128 fee, uint64 deadline, uint32 day, uint8 status))",
]);
const opened = parseAbiItem(
  "event Opened(uint256 indexed id, address indexed account, bytes32 indexed cardRef, uint256 amount, uint256 fee, bytes32 orderRef, uint64 deadline)",
);
const distAbi = parseAbi([
  "function claim(uint64 epoch, address account, address asset, uint256 amount, bytes32[] proof)",
  "function isClaimed(uint64 epoch, address account, address asset) view returns (bool)",
]);
const kernelAbi = parseAbi(["function execute(bytes32 mode, bytes executionCalldata)"]);
const epAbi = parseAbi(["function getNonce(address sender, uint192 key) view returns (uint256)"]);

/** ERC-7579 single-call mode (call type 0x00), as the app's userop.ts encodes it. */
const MODE_SINGLE = pad("0x00", { size: 32, dir: "right" });
/** The P-256 group order n (decimal). */
const P256_N = 115792089210356248762697446949407573529996955224135760342422259061068512044369n;

let rpcId = 0;
async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }, (_k, v) =>
      typeof v === "bigint" ? toHex(v) : v,
    ),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

export async function call(cfg: WithdrawConfig, to: Address, data: Hex): Promise<Hex> {
  return rpc<Hex>(cfg.rpcUrl, "eth_call", [{ to, data }, "latest"]);
}

export async function usdcBalance(cfg: WithdrawConfig, account: Address): Promise<bigint> {
  return BigInt(await call(cfg, cfg.usdc, encodeFunctionData({ abi: erc20, functionName: "balanceOf", args: [account] })));
}

export async function hypeBalance(cfg: WithdrawConfig, account: Address): Promise<bigint> {
  return BigInt(await rpc<Hex>(cfg.rpcUrl, "eth_getBalance", [account, "latest"]));
}

export type OpenOrder = { id: bigint; amount: bigint; fee: bigint; deadline: number };
/** Reload orders this account opened that are still open (status 1 = Open), from the escrow's Opened logs. */
export async function openOrders(cfg: WithdrawConfig, account: Address): Promise<OpenOrder[]> {
  const { encodeEventTopics, decodeFunctionResult } = await import("viem");
  const topics = encodeEventTopics({ abi: [opened], eventName: "Opened", args: { account } });
  const logs = await rpc<Array<{ topics: Hex[] }>>(cfg.rpcUrl, "eth_getLogs", [
    { address: cfg.reloadEscrow, fromBlock: toHex(cfg.deployBlock), toBlock: "latest", topics },
  ]);
  const out: OpenOrder[] = [];
  for (const l of logs) {
    const id = BigInt(l.topics[1] as Hex);
    const raw = await call(cfg, cfg.reloadEscrow, encodeFunctionData({ abi: escrowAbi, functionName: "orders", args: [id] }));
    const o = decodeFunctionResult({ abi: escrowAbi, functionName: "orders", data: raw });
    if (Number(o.status) === 1) out.push({ id, amount: o.amount, fee: o.fee, deadline: Number(o.deadline) });
  }
  return out;
}

export type Leaf = { epoch: number; chainEpoch: number; asset: Address; amount: bigint; proof: Hex[] };
/** Unclaimed leaves for the account from the exported files (./leaves/manifest.json, then each epoch file). */
export async function unclaimedLeaves(cfg: WithdrawConfig, account: Address, base = "./leaves/"): Promise<Leaf[]> {
  const res = await fetch(`${base}manifest.json`);
  if (!res.ok) return [];
  const manifest = (await res.json()) as { epochs: Array<{ epoch: number; chainEpoch: number; file: string }> };
  const out: Leaf[] = [];
  for (const e of manifest.epochs) {
    const f = (await (await fetch(`${base}${e.file}`)).json()) as {
      leaves: Array<{ account: string; asset: Address; amount: string; proof: Hex[] }>;
    };
    for (const l of f.leaves) {
      if (l.account.toLowerCase() !== account.toLowerCase()) continue;
      const data = encodeFunctionData({ abi: distAbi, functionName: "isClaimed", args: [BigInt(e.chainEpoch), account, l.asset] });
      if (BigInt(await call(cfg, cfg.rewardDistributor, data)) !== 0n) continue;
      out.push({ epoch: e.epoch, chainEpoch: e.chainEpoch, asset: l.asset, amount: BigInt(l.amount), proof: l.proof });
    }
  }
  return out;
}

export const transferCall = (cfg: WithdrawConfig, to: Address, amount: bigint) => ({
  to: cfg.usdc,
  data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, amount] }),
});
export const refundCall = (cfg: WithdrawConfig, id: bigint) => ({
  to: cfg.reloadEscrow,
  data: encodeFunctionData({ abi: escrowAbi, functionName: "refund", args: [id] }),
});
export const claimCall = (cfg: WithdrawConfig, account: Address, l: Leaf) => ({
  to: cfg.rewardDistributor,
  data: encodeFunctionData({
    abi: distAbi,
    functionName: "claim",
    args: [BigInt(l.chainEpoch), account, l.asset, l.amount, l.proof],
  }),
});

const fromB64 = (b: ArrayBuffer) => new Uint8Array(b);

/** DER ECDSA (r, s) to integers; s moved to the low half (the validator refuses high s). */
export function derToRs(der: Uint8Array): { r: bigint; s: bigint } {
  let i = 2;
  const read = () => {
    if (der[i] !== 0x02) throw new Error("bad DER signature");
    const len = der[i + 1] as number;
    const v = der.slice(i + 2, i + 2 + len);
    i += 2 + len;
    return BigInt(bytesToHex(v));
  };
  const r = read();
  let s = read();
  if (s > P256_N / 2n) s = P256_N - s;
  return { r, s };
}

const SIG_PARAMS = [
  { name: "authenticatorData", type: "bytes" },
  { name: "clientDataJSON", type: "string" },
  { name: "responseTypeLocation", type: "uint256" },
  { name: "r", type: "uint256" },
  { name: "s", type: "uint256" },
  { name: "usePrecompiled", type: "bool" },
] as const;

/** The WebAuthn validator signature from an assertion (same encoding as app/src/modules/accounts/userop.ts). */
export function encodeAssertion(authData: Uint8Array, clientDataJSON: string, der: Uint8Array, usePrecompile: boolean): Hex {
  const at = clientDataJSON.lastIndexOf('"type":"webauthn.get"');
  if (at < 0) throw new Error("not a passkey assertion");
  const { r, s } = derToRs(der);
  return encodeAbiParameters(SIG_PARAMS, [bytesToHex(authData), clientDataJSON, BigInt(at), r, s, usePrecompile]);
}

/** A well-formed stand-in signature for gas estimation (the real one is made after the hash is final). */
function dummySignature(usePrecompile: boolean): Hex {
  const cd = '{"type":"webauthn.get","challenge":"' + "A".repeat(43) + '","origin":"' + location.origin + '","crossOrigin":false}';
  return encodeAbiParameters(SIG_PARAMS, [
    `0x${"49".repeat(32)}0500000000` as Hex,
    cd,
    1n,
    BigInt(`0x${"11".repeat(32)}`),
    BigInt(`0x${"22".repeat(32)}`),
    usePrecompile,
  ]);
}

type Op = {
  sender: Address;
  nonce: bigint;
  callData: Hex;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  paymaster?: Address;
  paymasterVerificationGasLimit?: bigint;
  paymasterPostOpGasLimit?: bigint;
  paymasterData?: Hex;
  signature: Hex;
};

const big = (v: unknown) => BigInt(v as string);

/**
 * One call from the account as a UserOp: nonce (key 0, the root WebAuthn validator), gas (sponsor or bundler
 * estimate), the passkey assertion over the EntryPoint 0.7 hash, then eth_sendUserOperation; waits for the receipt.
 */
export async function sendCall(
  cfg: WithdrawConfig,
  account: Address,
  c: { to: Address; data: Hex },
  sign: (challenge: Uint8Array) => Promise<{ authData: Uint8Array; clientDataJSON: string; der: Uint8Array }>,
): Promise<{ userOpHash: Hex; txHash: Hex; success: boolean }> {
  const nonce = BigInt(
    await call(cfg, entryPoint07Address, encodeFunctionData({ abi: epAbi, functionName: "getNonce", args: [account, 0n] })),
  );
  const callData = encodeFunctionData({
    abi: kernelAbi,
    functionName: "execute",
    args: [MODE_SINGLE, encodePacked(["address", "uint256", "bytes"], [c.to, 0n, c.data])],
  });
  let fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  try {
    const g = await rpc<{ fast: { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex } }>(cfg.bundlerUrl, "pimlico_getUserOperationGasPrice", []);
    fees = { maxFeePerGas: big(g.fast.maxFeePerGas), maxPriorityFeePerGas: big(g.fast.maxPriorityFeePerGas) };
  } catch {
    const p = big(await rpc<Hex>(cfg.rpcUrl, "eth_gasPrice", []));
    fees = { maxFeePerGas: p * 2n, maxPriorityFeePerGas: p };
  }
  const op: Op = {
    sender: account,
    nonce,
    callData,
    callGasLimit: 0n,
    verificationGasLimit: 0n,
    preVerificationGas: 0n,
    ...fees,
    signature: dummySignature(cfg.usePrecompile),
  };
  if (cfg.paymasterUrl) {
    const s = await rpc<Record<string, Hex>>(cfg.paymasterUrl, "pm_sponsorUserOperation", [op, entryPoint07Address]);
    for (const k of [
      "callGasLimit",
      "verificationGasLimit",
      "preVerificationGas",
      "paymasterVerificationGasLimit",
      "paymasterPostOpGasLimit",
    ] as const)
      if (s[k] !== undefined) op[k] = big(s[k]);
    if (s.paymaster) op.paymaster = getAddress(s.paymaster);
    if (s.paymasterData) op.paymasterData = s.paymasterData;
  } else {
    const e = await rpc<Record<string, Hex>>(cfg.bundlerUrl, "eth_estimateUserOperationGas", [op, entryPoint07Address]);
    op.callGasLimit = big(e.callGasLimit);
    op.verificationGasLimit = (big(e.verificationGasLimit) * 12n) / 10n;
    op.preVerificationGas = (big(e.preVerificationGas) * 11n) / 10n;
  }
  const hash = getUserOperationHash({
    chainId: cfg.chainId,
    entryPointAddress: entryPoint07Address,
    entryPointVersion: "0.7",
    userOperation: { ...op, signature: "0x" },
  });
  const a = await sign(hexToBytes(hash));
  op.signature = encodeAssertion(a.authData, a.clientDataJSON, a.der, cfg.usePrecompile);
  const userOpHash = await rpc<Hex>(cfg.bundlerUrl, "eth_sendUserOperation", [op, entryPoint07Address]);
  for (let i = 0; i < 120; i++) {
    const r = await rpc<{ success: boolean; receipt: { transactionHash: Hex } } | null>(
      cfg.bundlerUrl,
      "eth_getUserOperationReceipt",
      [userOpHash],
    );
    if (r) return { userOpHash, txHash: r.receipt.transactionHash, success: r.success };
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("the operation was not mined in 2 minutes");
}

/** The browser passkey: an assertion over the challenge, rpId = this host (discoverable credential). */
export async function passkeySign(challenge: Uint8Array) {
  const cred = (await navigator.credentials.get({
    publicKey: { challenge: new Uint8Array(challenge), rpId: location.hostname, userVerification: "required", timeout: 60000 },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("cancelled");
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    authData: fromB64(r.authenticatorData),
    clientDataJSON: new TextDecoder().decode(r.clientDataJSON),
    der: fromB64(r.signature),
  };
}

// ---------------- page wiring (index.html holds every visible string) ----------------
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const text = (key: string, vars: Record<string, string> = {}) => {
  let s = ($(`t-${key}`)?.textContent ?? key).trim();
  for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, v);
  return s;
};
const usd = (micros: bigint) => (Number(micros) / 1e6).toFixed(2);

async function main(): Promise<void> {
  const cfg = (await (await fetch("./config.json")).json()) as WithdrawConfig;
  const status = (key: string, vars?: Record<string, string>) => {
    $("status").textContent = text(key, vars);
  };
  const acctInput = $("account") as HTMLInputElement;
  const q = new URLSearchParams(location.search).get("account");
  if (q) acctInput.value = q;
  ($("fund-routes") as HTMLAnchorElement).href = cfg.fundRoutesUrl;
  let account: Address | null = null;

  const run = async (c: { to: Address; data: Hex }) => {
    if (!account) return;
    status("signing");
    try {
      const r = await sendCall(cfg, account, c, passkeySign);
      status(r.success ? "done" : "failed", { tx: r.txHash });
    } catch (e) {
      status("error", { msg: (e as Error).message.slice(0, 200) });
    }
    await load();
  };

  async function load(): Promise<void> {
    if (!account) return;
    $("panel").hidden = false;
    const [bal, hype] = await Promise.all([usdcBalance(cfg, account), hypeBalance(cfg, account)]);
    $("usdc").textContent = usd(bal);
    $("gas-note").hidden = !(cfg.paymasterUrl === null && hype === 0n);
    $("sponsor-off").hidden = cfg.paymasterUrl !== null;
    const ol = $("orders");
    ol.replaceChildren();
    for (const o of await openOrders(cfg, account)) {
      const li = document.createElement("li");
      li.dataset.order = o.id.toString();
      li.textContent = `#${o.id} ${usd(o.amount + o.fee)} USDC `;
      const b = document.createElement("button");
      b.textContent = text("refund");
      b.onclick = () => run(refundCall(cfg, o.id));
      li.append(b);
      ol.append(li);
    }
    const ll = $("leaves");
    ll.replaceChildren();
    for (const l of await unclaimedLeaves(cfg, account as Address)) {
      const li = document.createElement("li");
      li.dataset.epoch = String(l.epoch);
      li.textContent = `${text("epoch")} ${l.epoch}: ${l.amount.toString()} (${l.asset}) `;
      const b = document.createElement("button");
      b.textContent = text("claim");
      b.onclick = () => run(claimCall(cfg, account as Address, l));
      li.append(b);
      ll.append(li);
    }
  }

  $("open").onclick = async () => {
    const v = acctInput.value.trim();
    if (!isAddress(v)) return status("bad-account");
    account = getAddress(v);
    await load();
  };
  $("send-all").onclick = async () => {
    const to = ($("to") as HTMLInputElement).value.trim();
    if (!account) return;
    if (!isAddress(to)) return status("bad-to");
    const bal = await usdcBalance(cfg, account);
    if (bal === 0n) return status("nothing");
    await run(transferCall(cfg, getAddress(to), bal));
  };
}

if (typeof document !== "undefined" && document.getElementById("withdraw-root")) void main();
