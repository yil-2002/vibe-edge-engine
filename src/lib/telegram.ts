import type { Transformer } from "grammy";
import { backoffDelay, defaultSleep } from "../shared/http";

export interface TelegramResult {
  ok: boolean;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

export interface TelegramRetryOptions {
  maxRetries?: number;
  /** `retry_after` shundan katta bo'lsa kutmaymiz — Worker vaqtini behuda yemaslik uchun. */
  maxRetryAfterSec?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Telegram Bot API javobini `429 retry_after` va 5xx bo'yicha qayta urinadi.
 * Tarmoq xatolarida qayta urinmaydi — sendMessage idempotent emas, dublikat bo'lmasin.
 */
export async function withTelegramRetry<T extends TelegramResult>(
  call: () => Promise<T>,
  options: TelegramRetryOptions = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const maxRetryAfterSec = options.maxRetryAfterSec ?? 30;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt++) {
    const result = await call();
    if (result.ok || attempt >= maxRetries) return result;

    if (result.error_code === 429) {
      const retryAfter = result.parameters?.retry_after ?? 1;
      if (retryAfter > maxRetryAfterSec) return result;
      await sleep(retryAfter * 1000);
      continue;
    }
    if (result.error_code !== undefined && result.error_code >= 500) {
      await sleep(backoffDelay(attempt, baseDelayMs));
      continue;
    }
    return result;
  }
}

export function telegramRetryTransformer(options: TelegramRetryOptions = {}): Transformer {
  return (prev, method, payload, signal) => withTelegramRetry(() => prev(method, payload, signal), options);
}

/** grammY dan tashqari xom Bot API chaqiruvi (logger uchun — bot ishdan chiqsa ham ishlasin). */
export async function rawTelegramCall(
  token: string,
  method: string,
  body: Record<string, unknown>,
  options: TelegramRetryOptions = {},
): Promise<TelegramResult> {
  return withTelegramRetry(async () => {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    try {
      return (await response.json()) as TelegramResult;
    } catch {
      return { ok: false, error_code: response.status, description: response.statusText };
    }
  }, options);
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** "message is not modified" — tahrirda bir xil matn yuborilganda Telegram qaytaradigan xavfsiz xato. */
export function isNotModifiedError(error: unknown): boolean {
  return error instanceof Error && /message is not modified/i.test(error.message);
}
