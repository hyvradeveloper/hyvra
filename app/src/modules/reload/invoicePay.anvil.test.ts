import { afterAll, describe, expect, test } from 'bun:test';
import { encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { closeRedis } from '../../lib/redis';
import { rpc } from '../../lib/rpcPool';
import { publicClient } from '../../lib/viem';
import { type RelayQuote, relaySettings } from '../relay/client';
import { PaySendError, payDeps, withSettlementLock } from './invoicePay';

// F2/F21 on a real chain: the settlement key's sign, broadcast and receipt steps against a plain local anvil (no fork,
// nothing reaches a live chain). Run alone with INVOICEPAY_ANVIL=1, RPC_URLS=http://127.0.0.1:<port>, CHAIN_ID=99901
// and SETTLEMENT_PRIVATE_KEY set to anvil's public default account 0 key. Skips otherwise.
const on = process.env.INVOICEPAY_ANVIL === '1';
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31' as Hex;
const REVERTER = '0x000000000000000000000000000000000000dEaD' as Hex;

function quote(depository: Hex, amountIn: bigint): RelayQuote {
  const item = (to: string, data: string) => ({ data: { to, data, value: '0', chainId: 99901 } });
  const approve = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [depository, amountIn],
  });
  const deposit = encodeFunctionData({
    abi: parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']),
    functionName: 'depositErc20',
    args: [depository, relaySettings.usdc as Hex, amountIn, `0x${'ab'.repeat(32)}`],
  });
  return {
    steps: [
      { id: 'approve', kind: 'transaction', items: [item(relaySettings.usdc, approve)] },
      { id: 'deposit', kind: 'transaction', items: [item(depository, deposit)] },
    ],
  } as unknown as RelayQuote;
}

afterAll(async () => {
  if (on) await closeRedis();
});

describe.skipIf(!on)('F2/F21 on anvil: settlement key sends', () => {
  test('F21: two payments at once under the settlement lock both mine, with consecutive nonces', async () => {
    const payer = payDeps.payerAddress() as Hex;
    const start = await publicClient.getTransactionCount({ address: payer });
    const both = await Promise.all([
      withSettlementLock(() => payDeps.send(quote(DEPOSITORY, 1n)), 30_000),
      withSettlementLock(() => payDeps.send(quote(DEPOSITORY, 2n)), 30_000),
    ]);
    expect(both.flat()).toHaveLength(4);
    expect(await publicClient.getTransactionCount({ address: payer })).toBe(start + 4);
  }, 90_000);

  test('F2: a deposit that would revert fails before broadcast: a definite failure', async () => {
    await rpc('anvil_setCode', [REVERTER, '0x60006000fd']);
    const err = await payDeps.send(quote(REVERTER, 1n)).catch((e) => e);
    expect(err).toBeInstanceOf(PaySendError);
    expect((err as PaySendError).depositMayBeSent).toBe(false);
  }, 60_000);
});
