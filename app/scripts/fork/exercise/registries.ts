/**
 * Todo 20b, rows R16 and R17: HyperAddressRegistry (EIP-712 consent from the HyperCore key, domain chainId 31337) and
 * NumberRegistry (claim an 8-digit number, pay by number). Hyper keys are fresh random keys made here (never printed).
 */
import { type Address, erc20Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { drawNumber } from '../../../src/modules/pay/numbers';
import { hyperAddressRegistryAbi, numberRegistryAbi } from '../../../src/shared/abi';
import { hyvraDomain } from '../../../src/shared/eip712';
import { FACTS } from '../lib';
import { bank, type Ctx, USDC } from './ctx';

const types = {
  LinkHyperAddress: [
    { name: 'account', type: 'address' },
    { name: 'hyperAddress', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export async function run(c: Ctx): Promise<void> {
  const reg = c.a.hyperAddressRegistry as Address;
  const abi = hyperAddressRegistryAbi;
  const chainId = await c.client.getChainId();
  const domain = hyvraDomain('HyvraHyperAddressRegistry', chainId, reg);
  const sign = (key: Hex, account: Address, hyper: Address, nonce: bigint) =>
    privateKeyToAccount(key).signTypedData({
      domain,
      types,
      primaryType: 'LinkHyperAddress',
      message: { account, hyperAddress: hyper, nonce },
    });

  await c.check('hyperlink.link-eip712-31337', 'success', async () => {
    if (chainId !== 31337) throw new Error(`chain ${chainId}`);
    const account = await c.fresh();
    const k1 = generatePrivateKey();
    const h1 = privateKeyToAccount(k1).address;
    const notes: string[] = [];
    // the app's domain (shared/eip712.ts) gives the same digest as the contract
    const { hashTypedData } = await import('viem');
    const local = hashTypedData({
      domain,
      types,
      primaryType: 'LinkHyperAddress',
      message: { account, hyperAddress: h1, nonce: 0n },
    });
    const onChain = await c.read<Hex>(reg, abi, 'digest', [account, h1, 0n]);
    if (local !== onChain) throw new Error(`digest mismatch: app ${local}, contract ${onChain}`);
    // another key signing for h1 is refused
    const other = await c.expectRevert('BadSignature', account, reg, abi, 'link', [
      h1,
      await sign(generatePrivateKey(), account, h1, 0n),
    ]);
    if (other.status !== 'pass') throw new Error(`other key: ${other.note}`);
    notes.push(`other key BadSignature ${other.tx}`);
    const sig0 = await sign(k1, account, h1, 0n);
    const l = await c.send(account, reg, abi, 'link', [h1, sig0]);
    if ((await c.read<Address>(reg, abi, 'hyperAddressOf', [account])) !== h1)
      throw new Error('link not set');
    notes.push(`link ${l.hash}`);
    // replay of the same signature (nonce moved to 1): refused. Unlink first so SameAddress cannot mask it.
    const u0 = await c.send(account, reg, abi, 'unlink');
    const replay = await c.expectRevert('BadSignature', account, reg, abi, 'link', [h1, sig0]);
    if (replay.status !== 'pass') throw new Error(`replay: ${replay.note}`);
    notes.push(`unlink immediate ${u0.hash}; replay BadSignature ${replay.tx}`);
    // relink at nonce 1 is a change (pending 6 h), even after an unlink
    const s1 = await sign(k1, account, h1, 1n);
    await c.send(account, reg, abi, 'link', [h1, s1]);
    const k2 = generatePrivateKey();
    const h2 = privateKeyToAccount(k2).address;
    const link = await c.read<{ current: Address; pending: Address; pendingUntil: bigint }>(
      reg,
      abi,
      'linkOf',
      [account],
    );
    const delay = await c.read<bigint>(reg, abi, 'CHANGE_DELAY');
    if (delay !== 21_600n) throw new Error(`change delay ${delay}, want 6 h`);
    notes.push(`relink after unlink is pending until +${delay}s (current ${link.current})`);
    const early = await c.expectRevert('StillPending', await c.fresh(), reg, abi, 'confirmChange', [account]);
    if (early.status !== 'pass') throw new Error(`confirm before 6 h: ${early.note}`);
    await c.warp(delay - 5n);
    const stillEarly = await c.expectRevert('StillPending', await c.fresh(), reg, abi, 'confirmChange', [
      account,
    ]);
    if (stillEarly.status !== 'pass') throw new Error(`confirm at 6 h - 5 s: ${stillEarly.note}`);
    await c.warp(10n);
    await c.send(await c.fresh(), reg, abi, 'confirmChange', [account]);
    if ((await c.read<Address>(reg, abi, 'hyperAddressOf', [account])) !== h1)
      throw new Error('change not applied');
    // a change to another address: pending, then unlink is immediate and clears it
    await c.send(account, reg, abi, 'link', [h2, await sign(k2, account, h2, 2n)]);
    const un = await c.send(account, reg, abi, 'unlink');
    const after = await c.read<{ current: Address; pending: Address }>(reg, abi, 'linkOf', [account]);
    if (
      after.current !== '0x0000000000000000000000000000000000000000' ||
      after.pending !== '0x0000000000000000000000000000000000000000'
    )
      throw new Error('unlink left a link');
    notes.push(
      `confirm before 6 h StillPending ${early.tx}; confirmed after 6 h; unlink with a pending change immediate ${un.hash}`,
    );
    return { tx: l.hash, gasUsed: l.gasUsed, note: notes.join('; ') };
  });

  const nr = c.a.numberRegistry as Address;
  await c.check('number.claim-and-pay', 'success', async () => {
    const alice = await c.fresh();
    const bob = await c.fresh();
    let n = drawNumber();
    while (
      (await c.read<Address>(nr, numberRegistryAbi, 'accountOf', [n])) !==
      '0x0000000000000000000000000000000000000000'
    )
      n = drawNumber();
    const r = await c.send(bob, nr, numberRegistryAbi, 'register', [n]);
    if ((await c.read<number>(nr, numberRegistryAbi, 'numberOf', [bob])) !== n) throw new Error('numberOf');
    const taken = await c.expectRevert('NumberTaken', await c.fresh(), nr, numberRegistryAbi, 'register', [
      n,
    ]);
    const range = await c.expectRevert(
      'OutOfRange',
      await c.fresh(),
      nr,
      numberRegistryAbi,
      'register',
      [9_999_999],
    );
    const twice = await c.expectRevert('AlreadyRegistered', bob, nr, numberRegistryAbi, 'register', [
      n === 99_999_999 ? n - 1 : n + 1,
    ]);
    for (const x of [taken, range, twice]) if (x.status !== 'pass') throw new Error(x.note);
    // pay by number: resolve on chain, transfer USDC to exactly that address
    await c.transferUsdc(await bank(c, USDC(50)), alice, USDC(10));
    const to = await c.read<Address>(nr, numberRegistryAbi, 'accountOf', [n]);
    const before = await c.usdc(bob);
    const pay = await c.transferUsdc(alice, to, USDC('2.5'));
    if ((await c.usdc(bob)) - before !== USDC('2.5')) throw new Error('payee did not receive');
    // a wrong (unclaimed) number resolves to the zero address, and the USDC transfer to it reverts
    let wrong = drawNumber();
    while (
      (await c.read<Address>(nr, numberRegistryAbi, 'accountOf', [wrong])) !==
      '0x0000000000000000000000000000000000000000'
    )
      wrong = drawNumber();
    const zero = await c.read<Address>(nr, numberRegistryAbi, 'accountOf', [wrong]);
    const bad = await c.expectRevert(
      'Error(ERC20: transfer to the zero address)',
      alice,
      FACTS.usdc as Address,
      erc20Abi,
      'transfer',
      [zero, USDC(1)],
    );
    return {
      tx: pay,
      note: `claimed ${n} (${r.hash}); paid 2.50 by number; taken/out-of-range/second-number reverted; wrong number ${wrong} -> ${zero}, transfer reverted ${bad.revert} ${bad.tx}`,
      status: bad.tx && bad.revert?.startsWith('Error(') ? 'pass' : 'fail',
    };
  });
}
