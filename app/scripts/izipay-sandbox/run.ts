/**
 * izipay SANDBOX check (BACKLOG 72). Calls OUR provider and adapter code against the izipay sandbox and prints each
 * response's HTTP status and a masked shape (no card number, CVV, expiry, key, secret or email is ever printed).
 *
 * Run (the owner's env file holds the key; never print it):
 *   set -a; . ~/.config/hyvra/izipay-sandbox.env; set +a
 *   IZIPAY_MODE=live IZIPAY_LIVE_WRITES=true IZIPAY_ACCOUNT_REF=sandbox REDIS_URL=redis://127.0.0.1:6379/12 \
 *     IZIPAY_CARDHOLDER_EMAIL=sandbox@get-hyvra.com bun scripts/izipay-sandbox/run.ts <step> [cardId]
 * Steps: balance | signcheck | fund | issue | poll <id> | card <id> | topup <id> [usd] | spend <id> | txns <id> |
 *        cards | topupc <id> <cents> | issuetype - <type> | sandboxotp <id> | otp <id> | applecode <id> | details <id> |
 *        return <id> | freeze <id> | unfreeze <id>
 * Refuses unless the key is a sandbox key (izpk_test_).
 */

import { closeRedis } from '../../src/lib/redis';
import { izipayAdapter } from '../../src/modules/cards/adapter';
import { PAN_SHAPED, parseProviderJson } from '../../src/modules/cards/domain';
import { type ProviderError, provider } from '../../src/modules/cards/provider';
import { cardSettings } from '../../src/modules/cards/settings';

if (!cardSettings.apiKey.startsWith('izpk_test_') || cardSettings.mode !== 'live') {
  console.error('refused: needs IZIPAY_MODE=live and a sandbox key (izpk_test_)');
  process.exit(2);
}

const SENSITIVE = /(number|pan|cvv|cvc|expir|exp_|secret|key|otp|token|password|email|address|holder)/i;
const SAFE =
  /^(success|status|issue_status|card_id|id|topup_id|transaction_id|code|currency|card_type|amount|amount_on_card|balance|available|available_balance|last4|type|network|pay_currency|created_at|updated_at|occurred_at|is_credit|merchant|mcc|fee|fees|total|limit|offset|count|frozen|state|message|page|card_status|client_card_ref|description|direction|kind|update)$/;

function mask(value: unknown, key = '', depth = 0): unknown {
  if (value === null) return null;
  if (Array.isArray(value))
    return depth > 5 ? `array(${value.length})` : value.slice(0, 3).map((v) => mask(v, key, depth + 1));
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, mask(v, k, depth + 1)]),
    );
  if (SENSITIVE.test(key) && key !== 'card_type' && key !== 'last4') return `[masked ${typeof value}]`;
  // card codes (OTP, Apple Pay) live under `code`; error codes are UPPER_SNAKE and stay readable
  if (key === 'code' && !(typeof value === 'string' && /^[A-Z][A-Z0-9_]+$/.test(value)))
    return '[masked code]';
  if (typeof value === 'string' && (PAN_SHAPED.test(value) || /izp[ks]_/.test(value))) return '[masked]';
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string' && /^-?\d{1,12}(\.\d{1,18})?$/.test(value)) return value;
  if ((SAFE.test(key) || key === 'note') && typeof value === 'string' && value.length <= 120) return value;
  return typeof value === 'string' ? `string(${value.length})` : typeof value;
}

// observe every HTTP exchange our provider makes: status + masked body (the real request still goes out unchanged)
const realFetch = cardSettings.fetch;
let tamper: ((h: Record<string, string>) => void) | undefined;
cardSettings.fetch = async (url, init) => {
  const headers = { ...(init.headers as Record<string, string>) };
  tamper?.(headers);
  const res = await realFetch(url, { ...init, headers });
  const text = await res.clone().text();
  let body: unknown = `non-json(${text.length})`;
  try {
    body = mask(parseProviderJson(text));
  } catch {}
  const path = new URL(url).pathname.replace(/^\/api\/v1/, '');
  const line = JSON.stringify({ http: `${init.method} ${path}`, status: res.status, body });
  if (PAN_SHAPED.test(line) || /izp[ks]_/.test(line))
    console.log(`${init.method} ${path} ${res.status} [line withheld]`);
  else console.log(line);
  return res;
};

const pace = () => new Promise((r) => setTimeout(r, 2500));
const [step, id = ''] = process.argv.slice(2);

async function run(): Promise<unknown> {
  switch (step) {
    case 'balance':
      return mask(await provider.balance());
    case 'signcheck': {
      await provider.balance();
      await pace();
      tamper = (h) => {
        h['x-signature'] = '0'.repeat(64);
      };
      try {
        await provider.balance();
        return 'bad signature ACCEPTED';
      } catch (e) {
        return `bad signature refused: ${(e as ProviderError).outcome} ${(e as ProviderError).code ?? ''}`;
      } finally {
        tamper = undefined;
      }
    }
    case 'fund':
      return mask(await provider.sandbox('fund', JSON.stringify({ amount_usd: 1000 })));
    case 'issue':
      return izipayAdapter.createCard('sandbox-check', id || `hyvra-sbx-${Date.now()}`);
    case 'card':
      return mask(await provider.card(id));
    case 'poll':
      for (let i = 0; i < 24; i++) {
        const data = mask(await provider.card(id)) as Record<string, unknown>;
        if (data.issue_status === 'issued' || data.issue_status === 'failed') return data.issue_status;
        await new Promise((r) => setTimeout(r, 10_000));
      }
      return 'still pending after 4 min';
    case 'topup': {
      const amount = BigInt(process.argv[4] ?? '20') * 1_000_000n;
      const res = await izipayAdapter.reloadCard(id, amount, `hyvra-sbx-tp-${Date.now()}`);
      await pace();
      const bal = await izipayAdapter.getCardBalance(id);
      return { reload: res, balanceMicros: bal.balanceMicros.toString() };
    }
    case 'cards':
      return mask(await provider.cards());
    case 'topupc': {
      // amount in cents, to read izipay's fee rounding
      const cents = BigInt(process.argv[4] ?? '555');
      const res = await izipayAdapter.reloadCard(id, cents * 10_000n, `hyvra-sbx-tpc-${Date.now()}`);
      return {
        reload: {
          ...res,
          supplier:
            res.supplier && Object.fromEntries(Object.entries(res.supplier).map(([k, v]) => [k, String(v)])),
        },
      };
    }
    case 'issuetype':
      return mask(
        await provider.issue(
          JSON.stringify({
            cardholder_email: cardSettings.cardholderEmail,
            card_type: process.argv[4] ?? 'mastercard_applepay',
            client_card_ref: `hyvra-sbx-t-${Date.now()}`,
            pay_currency: 'balance',
          }),
          `hyvra-sbx-t-${Date.now()}`,
        ),
      );
    case 'sandboxotp':
      return mask(await provider.sandbox('otp', JSON.stringify({ card_id: id })));
    case 'otp': {
      const r = await izipayAdapter.cardOtp(id);
      // shape only: never the code itself
      return {
        count: r.codes.length,
        windowMinutes: r.windowMinutes,
        codes: r.codes.map((c) => ({
          shaped: /^\d{4,8}$/.test(c.code),
          kind: c.kind,
          receivedAt: c.receivedAt,
        })),
      };
    }
    case 'applecode': {
      const r = await izipayAdapter.applePayCode(id);
      // shape only: never the code itself
      return {
        count: r.codes.length,
        windowMinutes: r.windowMinutes,
        codes: r.codes.map((c) => ({
          shaped: /^\d{4,8}$/.test(c.code),
          kind: c.kind,
          receivedAt: c.receivedAt,
        })),
      };
    }
    case 'details': {
      const d = await izipayAdapter.cardDetails(id);
      // shape only: never the values
      return {
        number: /^\d{15,19}$/.test(d.number),
        cvv: /^\d{3,4}$/.test(d.cvv),
        expMonth: /^\d{2}$/.test(d.expMonth),
        expYear: /^\d{4}$/.test(d.expYear),
      };
    }
    case 'spend':
      return mask(
        await provider.sandbox(
          'transaction',
          JSON.stringify({ card_id: id, amount: 3.5, merchant: 'Hyvra test' }),
        ),
      );
    case 'txns':
      return (await izipayAdapter.transactions(id, 0)).map((t) => ({
        ...t,
        amountMicros: t.amountMicros.toString(),
      }));
    case 'return': {
      const r = await izipayAdapter.refundUnused?.(id);
      await pace();
      const bal = await izipayAdapter.getCardBalance(id);
      return { r, balanceMicros: bal.balanceMicros.toString() };
    }
    case 'freeze':
      return izipayAdapter.freezeCard(id);
    case 'unfreeze':
      return izipayAdapter.unfreezeCard(id);
    default:
      return 'unknown step';
  }
}

try {
  console.log('result', JSON.stringify(await run()));
} catch (e) {
  const err = e as ProviderError & { code?: string };
  console.log(
    'error',
    JSON.stringify({ name: err.name, outcome: err.outcome, reason: err.reason, code: err.code }),
  );
} finally {
  await closeRedis();
}
