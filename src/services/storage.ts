import { rawTelegramCall } from "../lib/telegram";
import type { Env } from "../types";
import { redact } from "./logger";

/** R2 bepul tarifi 10 GB — 100 MB zaxira bilan qat'iy chegara. */
export const R2_MAX_BYTES = 9_900_000_000;
export const R2_USED_KEY = "r2:used_bytes";
export const R2_LIMIT_KEY = "r2:limit_reached";
export const R2_LIMIT_ALERT =
  "🛑 R2 xotira 9.9 GB limitiga yetdi. Bepul tarifdan chiqib ketmaslik uchun R2 ga yozish tizimi avtomatik o‘chirildi.";

export type R2PutValue = string | ArrayBuffer | ArrayBufferView;

type StorageEnv = Pick<Env, "STORAGE" | "ALBUM_KV" | "BOT_TOKEN" | "LOG_CHAT_ID">;

export function byteSize(value: R2PutValue): number {
  if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
  return value.byteLength;
}

export async function getR2UsedBytes(env: Pick<Env, "ALBUM_KV">): Promise<number> {
  const raw = await env.ALBUM_KV.get(R2_USED_KEY);
  const n = raw === null ? 0 : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function setUsed(env: Pick<Env, "ALBUM_KV">, bytes: number): Promise<void> {
  await env.ALBUM_KV.put(R2_USED_KEY, String(Math.max(0, Math.round(bytes))));
}

async function markLimitReached(env: StorageEnv): Promise<void> {
  // Bayroq allaqachon qo'yilgan bo'lsa — ogohlantirish qayta yuborilmaydi.
  if ((await env.ALBUM_KV.get(R2_LIMIT_KEY)) === "1") return;
  await env.ALBUM_KV.put(R2_LIMIT_KEY, "1");
  if (!env.BOT_TOKEN || !env.LOG_CHAT_ID) return;
  try {
    const result = await rawTelegramCall(
      env.BOT_TOKEN,
      "sendMessage",
      { chat_id: env.LOG_CHAT_ID, text: R2_LIMIT_ALERT },
      { maxRetries: 2, maxRetryAfterSec: 10 },
    );
    if (!result.ok) console.error(`[storage] limit ogohlantirishi yuborilmadi: ${redact(String(result.description ?? result.error_code))}`);
  } catch (error) {
    console.error("[storage] Telegram ga ulanib bo'lmadi", redact(error instanceof Error ? error.name : "NonError", 80));
  }
}

/**
 * Limitni tekshirib R2 ga yozadi. Limitga yetgan bo'lsa yozmaydi va `null` qaytaradi
 * (bir marta `LOG_CHAT_ID` ga ogohlantirish ketadi). Mavjud kalit ustidan yozilsa, eski hajm ayiriladi.
 * Eslatma: KV eventual-consistent — hisob taxminiy, 100 MB zaxira shu uchun.
 */
export async function safeR2Put(
  env: StorageEnv,
  key: string,
  value: R2PutValue,
  options?: R2PutOptions,
): Promise<R2Object | null> {
  if ((await env.ALBUM_KV.get(R2_LIMIT_KEY)) === "1") return null;

  const incoming = byteSize(value);
  const [used, existing] = await Promise.all([getR2UsedBytes(env), env.STORAGE.head(key)]);
  // Kontent o'zgarmagan bo'lsa (sha256 mos) — yozmaymiz va hisobni o'zgartirmaymiz.
  const hash = options?.customMetadata?.sha256;
  if (existing && hash && existing.customMetadata?.sha256 === hash) return existing;
  const previous = existing?.size ?? 0;
  const next = used - previous + incoming;

  if (next >= R2_MAX_BYTES) {
    await markLimitReached(env);
    return null;
  }

  const object = await env.STORAGE.put(key, value, options);
  await setUsed(env, next);
  return object;
}

/** R2 dan o'chiradi va hajmini hisobdan ayiradi. */
export async function safeR2Delete(env: StorageEnv, key: string): Promise<void> {
  const existing = await env.STORAGE.head(key);
  await env.STORAGE.delete(key);
  if (!existing) return;
  const next = (await getR2UsedBytes(env)) - existing.size;
  await setUsed(env, next);
  // Joy bo'shasa yozish qayta yoqiladi (keyingi to'lishda ogohlantirish yana ketadi).
  if (next < R2_MAX_BYTES && (await env.ALBUM_KV.get(R2_LIMIT_KEY)) === "1") {
    await env.ALBUM_KV.delete(R2_LIMIT_KEY);
  }
}

export function formatR2Usage(usedBytes: number): string {
  return `${(usedBytes / 1_000_000).toFixed(1)} MB / 9.9 GB`;
}
