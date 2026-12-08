import { encodeFunctionData, type Hex, parseAbi } from 'viem';

/**
 * Test builder for the live Relay `protocol.v2` order and its depositErc20 call (chain-facts F31/F33, 2026-12-08).
 * The order id is a fixed test value; Relay's own ids are opaque.
 */
export const ORDER_ID = `0x${'2e'.repeat(32)}` as Hex;
const abi = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']);

export function depositData(depositor: string, token: string, amount: bigint, id: Hex = ORDER_ID): Hex {
  return encodeFunctionData({
    abi,
    functionName: 'depositErc20',
    args: [depositor as Hex, token as Hex, amount, id],
  });
}

export function relayOrder(o: {
  user: string;
  recipient: string;
  amount: bigint;
  originChain: string;
  destinationChain: string;
  originCurrency: string;
  destinationCurrency: string;
  minimumOut: bigint;
  depository: string;
}) {
  return {
    v2: {
      orderId: ORDER_ID,
      hubType: 'onchain',
      orderData: {
        version: 'v1',
        inputs: [
          {
            payment: {
              chainId: o.originChain,
              currency: o.originCurrency,
              amount: o.amount.toString(),
              weight: '1',
            },
            refunds: [
              { chainId: o.originChain, recipient: o.user, currency: o.originCurrency, minimumAmount: '0' },
              {
                chainId: o.destinationChain,
                recipient: o.recipient,
                currency: o.destinationCurrency,
                minimumAmount: '0',
              },
            ],
          },
        ],
        output: {
          chainId: o.destinationChain,
          payments: [
            {
              recipient: o.recipient,
              currency: o.destinationCurrency,
              minimumAmount: o.minimumOut.toString(),
            },
          ],
          calls: [],
        },
        fees: [],
      },
      paymentDetails: {
        chainId: o.originChain,
        depository: o.depository,
        currency: o.originCurrency,
        amount: o.amount.toString(),
      },
    },
  };
}
