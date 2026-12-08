import { config, secrets } from '../../config';

export const TELEGRAM_HOST = 'api.telegram.org';

export const telegramSettings = {
  token: secrets.TELEGRAM_BOT_TOKEN,
  chatId: config.TELEGRAM_OPS_CHAT_ID,
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

/** The bot API URL for a method. The host is a constant and the token must look like a bot token, so no setting can redirect it. */
export function telegramUrl(token: string, method: 'sendMessage'): string | null {
  if (!/^\d{3,20}:[A-Za-z0-9_-]{20,80}$/.test(token)) return null;
  const url = `https://${TELEGRAM_HOST}/bot${token}/${method}`;
  return new URL(url).hostname === TELEGRAM_HOST ? url : null;
}

/** R14: posts one ops message to the team chat. false when unconfigured or when Telegram refuses. Never throws. */
export async function sendTelegram(text: string): Promise<boolean> {
  const url = telegramUrl(telegramSettings.token, 'sendMessage');
  if (!url || !telegramSettings.chatId) return false;
  try {
    const res = await telegramSettings.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: telegramSettings.chatId,
        text: text.slice(0, 3500),
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
