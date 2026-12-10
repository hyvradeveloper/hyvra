import { afterAll, describe, expect, test } from 'bun:test';
import {
  quoteToHyperCore,
  RELAY_HYPERCORE_CHAIN_ID,
  RELAY_HYPERCORE_USDC,
  relayDeps,
  relayRequestTxHashes,
} from './client';

const saved = { ...relayDeps };
afterAll(() => Object.assign(relayDeps, saved));

describe('relay client', () => {
  test('EXACT_INPUT quote to the HyperCore perp balance', async () => {
    let body: Record<string, unknown> = {};
    relayDeps.fetch = async (_u, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          steps: [
            {
              id: 'deposit',
              kind: 'transaction',
              items: [
                {
                  data: {
                    to: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
                    data: '0x',
                    value: '0',
                    chainId: 99901,
                  },
                },
              ],
            },
          ],
          details: {
            recipient: '0x2',
            currencyIn: { amount: '10000000' },
            currencyOut: { amount: '996441600' },
          },
        }),
      );
    };
    const q = await quoteToHyperCore({ user: '0x1', recipient: '0x2', amountMicros: 10_000_000n });
    expect(body).toMatchObject({
      originChainId: 99901,
      destinationChainId: RELAY_HYPERCORE_CHAIN_ID,
      destinationCurrency: RELAY_HYPERCORE_USDC,
      amount: '10000000',
      tradeType: 'EXACT_INPUT',
      recipient: '0x2',
      refundTo: '0x1',
    });
    expect(q.details.currencyOut.amount).toBe('996441600');
  });

  test('bad shape or status is upstream unavailable', async () => {
    relayDeps.fetch = async () => new Response(JSON.stringify({ nope: 1 }));
    await expect(quoteToHyperCore({ user: '0x1', recipient: '0x2', amountMicros: 1n })).rejects.toThrow(
      'unexpected shape',
    );
    relayDeps.fetch = async () => new Response('{}', { status: 500 });
    await expect(quoteToHyperCore({ user: '0x1', recipient: '0x2', amountMicros: 1n })).rejects.toThrow(
      'failed',
    );
  });
});

describe('relayRequestTxHashes (card pay refund matching)', () => {
  test('returns the outgoing tx hashes of the status answer, lowercased; anything else is empty', async () => {
    const good = `0x${'Ab'.repeat(32)}`;
    let url = '';
    relayDeps.fetch = async (u) => {
      url = String(u);
      return new Response(
        JSON.stringify({ status: 'refund', inTxHashes: [`0x${'11'.repeat(32)}`], txHashes: [good, 'x', 7] }),
      );
    };
    expect(await relayRequestTxHashes('0xreq')).toEqual([good.toLowerCase()]);
    expect(url).toContain('/intents/status/v3?requestId=0xreq');
    relayDeps.fetch = async () => new Response(JSON.stringify({ status: 'refund' }));
    expect(await relayRequestTxHashes('0xreq')).toEqual([]);
    relayDeps.fetch = async () => new Response('{}', { status: 500 });
    expect(await relayRequestTxHashes('0xreq')).toEqual([]);
    relayDeps.fetch = async () => {
      throw new Error('down');
    };
    expect(await relayRequestTxHashes('0xreq')).toEqual([]);
  });
});
