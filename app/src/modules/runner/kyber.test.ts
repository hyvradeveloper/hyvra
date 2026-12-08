import { afterEach, describe, expect, test } from 'bun:test';
import type { Address } from 'viem';
import { assertBuildSafe, KYBER_ROUTER, kyberBuild, kyberDeps, kyberRoute, slippageFor } from './kyber';
import { KYBER_NATIVE, USDC } from './pools';
import { swapCalldata } from './testkit';

const saved = { ...kyberDeps };
afterEach(() => Object.assign(kyberDeps, saved));
const DIST = '0x00000000000000000000000000000000000000a2' as Address;
const OTHER = '0x00000000000000000000000000000000000000ff' as Address;
const base = {
  tokenIn: USDC,
  tokenOut: KYBER_NATIVE,
  amount: 1_000_000_000n,
  recipient: DIST,
  minOut: 17n * 10n ** 18n,
};
const expectOk = {
  router: KYBER_ROUTER,
  recipient: DIST,
  tokenIn: USDC,
  amountIn: 1_000_000_000n,
  minOut: 17n * 10n ** 18n,
  tokenOut: KYBER_NATIVE,
};

describe('assertBuildSafe', () => {
  test('a safe build passes', () => {
    expect(() =>
      assertBuildSafe({ to: KYBER_ROUTER, data: swapCalldata(base), value: 0n }, expectOk),
    ).not.toThrow();
  });
  const cases: Array<[string, Parameters<typeof assertBuildSafe>[0]]> = [
    ['router', { to: OTHER, data: swapCalldata(base), value: 0n }],
    ['recipient', { to: KYBER_ROUTER, data: swapCalldata({ ...base, recipient: OTHER }), value: 0n }],
    [
      'tokenIn/amountIn',
      { to: KYBER_ROUTER, data: swapCalldata({ ...base, amount: base.amount + 1n }), value: 0n },
    ],
    ['minOut', { to: KYBER_ROUTER, data: swapCalldata({ ...base, minOut: base.minOut - 1n }), value: 0n }],
    ['value', { to: KYBER_ROUTER, data: swapCalldata(base), value: 1n }],
  ];
  for (const [name, b] of cases)
    test(`unsafe build refused ${name}`, () => {
      expect(() => assertBuildSafe(b, expectOk)).toThrow('unsafe kyber build');
    });
  test('unsafe build refused fee and foreign calldata', () => {
    const fee = swapCalldata({ ...base, feeReceivers: [OTHER], feeAmounts: [1n] });
    expect(() => assertBuildSafe({ to: KYBER_ROUTER, data: fee, value: 0n }, expectOk)).toThrow('fee');
    expect(() => assertBuildSafe({ to: KYBER_ROUTER, data: '0xdeadbeef', value: 0n }, expectOk)).toThrow(
      'calldata',
    );
    const other = swapCalldata({ ...base, tokenIn: OTHER });
    expect(() => assertBuildSafe({ to: KYBER_ROUTER, data: other, value: 0n }, expectOk)).toThrow('tokenIn');
  });
});

describe('kyber http (mocked)', () => {
  test('route must echo the request and name the verified router', async () => {
    let url = '';
    let headers: Record<string, string> = {};
    const answer = (router: string, amountIn = '1000') =>
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            routerAddress: router,
            routeSummary: { tokenIn: USDC, tokenOut: KYBER_NATIVE, amountIn, amountOut: '17' },
          },
        }),
      );
    kyberDeps.fetch = async (u, init) => {
      url = u;
      headers = (init?.headers ?? {}) as Record<string, string>;
      return answer(KYBER_ROUTER);
    };
    const s = await kyberRoute(USDC, KYBER_NATIVE, 1000n);
    expect(s.amountOut).toBe('17');
    expect(url).toContain('/elysium/api/v1/routes?');
    expect(headers['x-client-id']).toBe('hyvra');
    kyberDeps.fetch = async () => answer(OTHER);
    await expect(kyberRoute(USDC, KYBER_NATIVE, 1000n)).rejects.toThrow('does not match');
    kyberDeps.fetch = async () => answer(KYBER_ROUTER, '999');
    await expect(kyberRoute(USDC, KYBER_NATIVE, 1000n)).rejects.toThrow('does not match');
    kyberDeps.fetch = async () => new Response('down', { status: 503 });
    await expect(kyberRoute(USDC, KYBER_NATIVE, 1000n)).rejects.toThrow('kyber http 503');
  });
  test('build sends a slippage that keeps minReturn at or above our minOut', async () => {
    let sent: Record<string, unknown> = {};
    kyberDeps.fetch = async (_u, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ data: { routerAddress: KYBER_ROUTER, data: '0x1234', transactionValue: '0' } }),
      );
    };
    kyberDeps.nowSec = () => 1000;
    const b = await kyberBuild(
      { tokenIn: USDC, tokenOut: KYBER_NATIVE, amountIn: '1', amountOut: '10000' },
      DIST,
      DIST,
      9951n,
    );
    expect(b.to).toBe(KYBER_ROUTER);
    expect(sent.slippageTolerance).toBe(49);
    expect(sent.deadline).toBe(1300);
    expect((10000n * (10000n - 49n)) / 10000n >= 9951n).toBe(true);
    expect(() => slippageFor(9950n, 9951n)).toThrow('below the TWAP floor');
  });
});
