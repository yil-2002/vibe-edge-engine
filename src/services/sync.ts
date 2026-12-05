import { z } from "zod";
import type { Env } from "../types";

/** Kanal sinxronizatori (GitHub Actions runner) holati — `ALBUM_KV` da. */
export const SYNC_STATE_KEY = "sync:state";

/** POST tanasi uchun chegara: bir necha yuz kanal uchun ham yetarli. */
export const MAX_SYNC_STATE_BYTES = 16 * 1024;

const lastMessageIdMap = z
  .record(z.string().regex(/^-?\d{1,20}$/), z.number().int().nonnegative())
  .refine((m) => Object.keys(m).length <= 500, "too many channels");

/** Yiqilgan postlar: shuncha ishga tushishdan keyin ham o'tmasa ro'yxatdan chiqariladi. */
export const MAX_FAILED_RUNS = 3;
export const MAX_FAILED_PER_CHAT = 100;

const messageIds = z.array(z.number().int().positive()).max(100);
const failedChanges = z.record(z.string().regex(/^-?\d{1,20}$/), z.object({ add: messageIds.optional(), remove: messageIds.optional() }));

export type FailedChanges = z.infer<typeof failedChanges>;
type FailedMap = Record<string, Record<string, number>>;

export const syncStatePayloadSchema = z.object({ last_message_id: lastMessageIdMap, failed: failedChanges.optional() });

export interface SyncState {
  last_message_id: Record<string, number>;
  /** chat → { xabar ID: necha marta yiqilgan } */
  failed?: FailedMap;
  updated_at: string;
}

export async function getSyncState(kv: KVNamespace): Promise<Record<string, unknown>> {
  const raw = await kv.get(SYNC_STATE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Yangi checkpoint larni mavjud holatga birlashtiradi. Har kanal uchun kattaroq qiymat qoladi —
 * kechikkan/qayta yuborilgan so'rov checkpoint ni orqaga surmaydi.
 */
function mergeFailed(current: unknown, changes: FailedChanges): FailedMap {
  const result: FailedMap = current && typeof current === "object" ? structuredClone(current as FailedMap) : {};
  for (const [chat, { add = [], remove = [] }] of Object.entries(changes)) {
    const list = result[chat] ?? {};
    for (const id of remove) delete list[id];
    for (const id of add) {
      const runs = (list[id] ?? 0) + 1;
      if (runs >= MAX_FAILED_RUNS) delete list[id];
      else list[id] = runs;
    }
    const kept = Object.entries(list).slice(-MAX_FAILED_PER_CHAT);
    if (kept.length > 0) result[chat] = Object.fromEntries(kept);
    else delete result[chat];
  }
  return result;
}

/** GET javobi uchun: chat → xabar ID lar ro'yxati. */
export function failedIds(failed: unknown): Record<string, number[]> {
  if (!failed || typeof failed !== "object") return {};
  return Object.fromEntries(Object.entries(failed as FailedMap).map(([chat, list]) => [chat, Object.keys(list).map(Number)]));
}

export async function saveSyncState(
  kv: KVNamespace,
  updates: Record<string, number>,
  now = new Date(),
  changes: FailedChanges = {},
): Promise<SyncState> {
  const current = await getSyncState(kv);
  const prev = lastMessageIdMap.safeParse(current.last_message_id);
  const merged: Record<string, number> = { ...(prev.success ? prev.data : {}) };
  for (const [chat, id] of Object.entries(updates)) {
    merged[chat] = Math.max(merged[chat] ?? 0, id);
  }
  const failed = mergeFailed(current.failed, changes);
  const state: SyncState = { last_message_id: merged, updated_at: now.toISOString(), ...(Object.keys(failed).length > 0 ? { failed } : {}) };
  await kv.put(SYNC_STATE_KEY, JSON.stringify(state));
  return state;
}

const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type DispatchResult =
  | { ok: true }
  | { ok: false; reason: "not_configured" | "http_error"; status?: number; repo?: string; message?: string; acceptedPermissions?: string };

/** GitHub `repository_dispatch` (event_type: tg_sync) — runner workflow ni ishga tushiradi. */
export async function triggerGithubSync(
  env: Pick<Env, "GITHUB_PAT" | "GITHUB_REPO">,
  fetchFn: typeof fetch = fetch,
): Promise<DispatchResult> {
  const repo = env.GITHUB_REPO?.trim();
  if (!env.GITHUB_PAT || !repo || !GITHUB_REPO.test(repo)) return { ok: false, reason: "not_configured" };
  const response = await fetchFn(`https://api.github.com/repos/${repo}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GITHUB_PAT}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "vibe-edge-engine",
    },
    body: JSON.stringify({ event_type: "tg_sync" }),
  });
  // Muvaffaqiyatda GitHub 204 qaytaradi.
  if (!response.ok) {
    let message: string | undefined;
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === "string") message = body.message.slice(0, 200);
    } catch {
      // tana JSON emas — muhim emas
    }
    const accepted = response.headers.get("x-accepted-github-permissions") ?? undefined;
    return {
      ok: false,
      reason: "http_error",
      status: response.status,
      repo,
      ...(message ? { message } : {}),
      ...(accepted ? { acceptedPermissions: accepted } : {}),
    };
  }
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Kanal juftliklari ro'yxati (avvalgi SYNC_MAP secret o'rniga)         */
/* ------------------------------------------------------------------ */

export const SYNC_MAP_KEY = "sync:map";
export const MAX_SYNC_PAIRS = 50;

export type SyncTarget = number | "me";

export interface SyncPair {
  source: number;
  target: SyncTarget;
  label?: string;
}

const chatIdNumber = z.number().int().refine((n) => n !== 0 && Number.isSafeInteger(n));

const syncPairSchema = z.object({
  source: chatIdNumber,
  target: z.union([chatIdNumber, z.literal("me")]),
  label: z.string().max(128).optional(),
});

const syncMapSchema = z.array(syncPairSchema).max(MAX_SYNC_PAIRS);

export async function getSyncMap(kv: KVNamespace): Promise<SyncPair[]> {
  const raw = await kv.get(SYNC_MAP_KEY);
  if (!raw) return [];
  try {
    const parsed = syncMapSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export async function saveSyncMap(kv: KVNamespace, pairs: SyncPair[]): Promise<void> {
  await kv.put(SYNC_MAP_KEY, JSON.stringify(syncMapSchema.parse(pairs)));
}

export const pairKey = (p: Pick<SyncPair, "source" | "target">): string => `${p.source}:${p.target}`;

export type AddPairResult = { ok: true; pairs: SyncPair[] } | { ok: false; reason: "duplicate" | "same" | "limit" };

export async function addSyncPair(kv: KVNamespace, pair: SyncPair): Promise<AddPairResult> {
  if (pair.source === pair.target) return { ok: false, reason: "same" };
  const pairs = await getSyncMap(kv);
  if (pairs.some((p) => pairKey(p) === pairKey(pair))) return { ok: false, reason: "duplicate" };
  if (pairs.length >= MAX_SYNC_PAIRS) return { ok: false, reason: "limit" };
  const label = pair.label?.trim().slice(0, 128);
  const next = [...pairs, { source: pair.source, target: pair.target, ...(label ? { label } : {}) }];
  await saveSyncMap(kv, next);
  return { ok: true, pairs: next };
}

export async function removeSyncPair(kv: KVNamespace, key: string): Promise<SyncPair[]> {
  const pairs = await getSyncMap(kv);
  const next = pairs.filter((p) => pairKey(p) !== key);
  if (next.length !== pairs.length) await saveSyncMap(kv, next);
  return next;
}

/**
 * Foydalanuvchi yuborgan kanal havolasini/ID sini chat ID ga aylantiradi:
 * `https://t.me/c/1234567890/55` → -1001234567890, `-100...` / `-123` → o'zi.
 */
export function parseChatRef(input: string): number | null {
  const text = input.trim();
  const link = /^(?:https?:\/\/)?(?:t|telegram)\.me\/c\/(\d{1,16})(?:\/\d+)*\/?(?:\?.*)?$/i.exec(text);
  const value = link ? Number(`-100${link[1]}`) : /^-\d{1,20}$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(value) && value !== 0 ? value : null;
}
