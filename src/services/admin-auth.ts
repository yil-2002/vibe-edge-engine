import { timingSafeEqual } from "../lib/security";

/** Admin sessiyasi va brute-force hisoblagichi `ALBUM_KV` da saqlanadi. */
export const ADMIN_MAX_FAILS = 5;
export const ADMIN_LOCK_TTL_SEC = 15 * 60;
/** Barcha akkauntlar bo'yicha umumiy chegara — ko'p akkauntli brute-force ga qarshi. */
export const ADMIN_GLOBAL_MAX_FAILS = 20;
/** Sessiya muddati: 7 kundan keyin qayta `/auth` kerak. */
export const ADMIN_SESSION_TTL_SEC = 7 * 24 * 60 * 60;

export const adminAuthKey = (userId: number): string => `admin:auth:${userId}`;
export const adminFailKey = (userId: number): string => `admin:fail:${userId}`;
export const ADMIN_GLOBAL_FAIL_KEY = "admin:fail:global";
/** `/auth` parolsiz yuborilgach — keyingi oddiy xabar parol sifatida qabul qilinadi. */
export const adminAwaitKey = (userId: number): string => `admin:await:${userId}`;
export const ADMIN_AWAIT_TTL_SEC = 5 * 60;

type Kv = Pick<KVNamespace, "get" | "put" | "delete">;

/** `ADMIN_USER_IDS` ("123, 456") → to'plam. Bo'sh yoki sozlanmagan bo'lsa `null` (cheklov yo'q). */
export function parseAdminIds(raw: string | undefined): Set<number> | null {
  if (!raw) return null;
  const ids = raw
    .split(/[\s,]+/)
    .filter((part) => /^\d{1,20}$/.test(part))
    .map(Number)
    .filter(Number.isSafeInteger);
  return ids.length > 0 ? new Set(ids) : null;
}

/** Allowlist sozlanmagan bo'lsa — hamma ruxsatli (avvalgi xatti-harakat). */
export function isAllowedAdmin(userId: number, allowedIds: string | undefined): boolean {
  const allowed = parseAdminIds(allowedIds);
  return allowed === null || allowed.has(userId);
}

export async function isAdminAuthorized(kv: Kv, userId: number | undefined, allowedIds?: string): Promise<boolean> {
  if (userId === undefined) return false;
  if (!isAllowedAdmin(userId, allowedIds)) return false;
  return (await kv.get(adminAuthKey(userId))) === "1";
}

export type AuthAttempt =
  | { status: "ok" }
  | { status: "wrong"; remaining: number }
  | { status: "locked" }
  | { status: "forbidden" };

async function readCount(kv: Kv, key: string): Promise<number> {
  const n = Number(await kv.get(key));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** Umumiy hisoblagich `"<soni>:<expiresAt unix>"` ko'rinishida; oyna tugagan yoki yaroqsiz bo'lsa — yangi oyna. */
async function readGlobal(kv: Kv, now: number): Promise<{ count: number; expiresAt: number }> {
  const match = /^(\d+):(\d+)$/.exec((await kv.get(ADMIN_GLOBAL_FAIL_KEY)) ?? "");
  const count = Number(match?.[1]);
  const expiresAt = Number(match?.[2]);
  // KV `expiration` kamida 60 s kelajakda bo'lishi shart.
  if (match && expiresAt > now + 60) return { count, expiresAt };
  return { count: 0, expiresAt: now + ADMIN_LOCK_TTL_SEC };
}

/**
 * Parolni tekshiradi. Foydalanuvchi bo'yicha 5 ta yoki umumiy 20 ta xatodan keyin 15 daqiqa blok
 * (foydalanuvchi blokida har xatoda TTL yangilanadi, umumiy blok — qat'iy 15 daqiqalik oyna). Bloklangan holatda to'g'ri parol ham qabul qilinmaydi.
 * Allowlist dan tashqari akkaunt — `forbidden`, hisoblagichlarga tegmaydi. Bo'sh `expected` — hech qachon ruxsat yo'q.
 */
export async function attemptAdminAuth(
  kv: Kv,
  userId: number,
  password: string,
  expected: string | undefined,
  allowedIds?: string,
): Promise<AuthAttempt> {
  if (!isAllowedAdmin(userId, allowedIds)) return { status: "forbidden" };

  const now = Math.floor(Date.now() / 1000);
  const [fails, global] = await Promise.all([readCount(kv, adminFailKey(userId)), readGlobal(kv, now)]);
  const globalFails = global.count;
  if (fails >= ADMIN_MAX_FAILS || globalFails >= ADMIN_GLOBAL_MAX_FAILS) return { status: "locked" };

  if (expected && password && timingSafeEqual(password, expected)) {
    await Promise.all([
      kv.put(adminAuthKey(userId), "1", { expirationTtl: ADMIN_SESSION_TTL_SEC }),
      kv.delete(adminFailKey(userId)),
    ]);
    return { status: "ok" };
  }

  const next = fails + 1;
  const nextGlobal = globalFails + 1;
  await Promise.all([
    kv.put(adminFailKey(userId), String(next), { expirationTtl: ADMIN_LOCK_TTL_SEC }),
    // Qat'iy oyna: muddat birinchi xatodan hisoblanadi va uzaytirilmaydi — hujumchi blokni cheksiz cho'za olmaydi.
    kv.put(ADMIN_GLOBAL_FAIL_KEY, `${nextGlobal}:${global.expiresAt}`, { expiration: global.expiresAt }),
  ]);
  if (next >= ADMIN_MAX_FAILS || nextGlobal >= ADMIN_GLOBAL_MAX_FAILS) return { status: "locked" };
  return { status: "wrong", remaining: Math.min(ADMIN_MAX_FAILS - next, ADMIN_GLOBAL_MAX_FAILS - nextGlobal) };
}

export async function logoutAdmin(kv: Kv, userId: number): Promise<void> {
  await kv.delete(adminAuthKey(userId));
}
