import type { Api } from "grammy";

/** Bot ishlashi uchun zarur update turlari (inline tugmalar — callback_query). */
export const REQUIRED_UPDATES = ["message", "edited_message", "channel_post", "edited_channel_post", "callback_query"] as const;

let verified = false;

/** Testlar uchun. */
export function resetWebhookHealCache(): void {
  verified = false;
}

/**
 * Webhook `allowed_updates` ro'yxatida zarur tur (ayniqsa callback_query) bo'lmasa —
 * o'sha URL va secret bilan qayta o'rnatadi. Izolyatsiyada bir marta tekshiriladi.
 * Natija: "ok" | "fixed" | "no_webhook".
 */
export async function ensureWebhookUpdates(api: Api, secretToken: string): Promise<"ok" | "fixed" | "no_webhook"> {
  if (verified) return "ok";
  const info = await api.getWebhookInfo();
  if (!info.url) return "no_webhook";
  const allowed = info.allowed_updates ?? [];
  // Bo'sh ro'yxat = Telegram standarti (callback_query kiradi).
  const missing = allowed.length === 0 ? [] : REQUIRED_UPDATES.filter((u) => !allowed.includes(u));
  if (missing.length === 0) {
    verified = true;
    return "ok";
  }
  const merged = [...new Set([...allowed, ...REQUIRED_UPDATES])] as typeof REQUIRED_UPDATES[number][];
  await api.setWebhook(info.url, { secret_token: secretToken, allowed_updates: merged });
  verified = true;
  return "fixed";
}
