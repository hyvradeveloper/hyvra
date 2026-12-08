import { expect, test } from 'bun:test';
import {
  ANVIL,
  chainById,
  ELYSIUM,
  ELYSIUM_TESTNET,
  HYPEREVM,
  HYPEREVM_TESTNET,
  UnknownChain,
} from './chain';

test('chainById knows 99901 99801 999 998 31337', () => {
  expect(chainById(99901)).toBe(ELYSIUM);
  expect(chainById(99801)).toBe(ELYSIUM_TESTNET);
  expect(chainById(999)).toBe(HYPEREVM);
  expect(chainById(998)).toBe(HYPEREVM_TESTNET);
  expect(chainById(31337)).toBe(ANVIL);
  expect(ELYSIUM.nativeCurrency).toEqual({ name: 'HYPE', symbol: 'HYPE', decimals: 18 });
  expect(ELYSIUM.rpcUrls.default.http[0]).toBe('https://rpc.elysium.kinetiq.xyz');
});

test('chainById throws UnknownChain for anything else', () => {
  expect(() => chainById(Number(`${46}${63}`))).toThrow(UnknownChain);
  expect(() => chainById(1)).toThrow(UnknownChain);
});
