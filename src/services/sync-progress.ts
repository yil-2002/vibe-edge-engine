import { eq } from "drizzle-orm";
import { InlineKeyboard, type Api } from "grammy";
import { z } from "zod";
import type { Database } from "../db";
import { syncKv } from "../db/schema";
import { escapeHtml, isNotModifiedError } from "../lib/telegram";

/** Runner yuboradigan jonli holat — faqat hisoblagichlar, ID/matn/fayl nomi yo'q. */
export const SYNC_STATUS_KEY = "sync:status";
/** Bitta yangilanib turadigan jonli xabar manzili. */
export const SYNC_LIVE_KEY = "sync:live";
export const STATUS_REFRESH_DATA = "st:refresh";
export const MAX_PROGRESS_BYTES = 2 * 1024;
/** Runner har ~8 s da yozadi; shundan uzoq jimlik — job uzilgan deb ko'rsatiladi. */
export const STALE_AFTER_MS = 3 * 60 * 1000;

const count = z.number().int().nonnegative().max(1_000_000_000);

export const progressSchema = z.object({
  state: z.enum(["idle", "running", "flood_wait", "error", "done"]),
  done: count,
  total: count,
  failed: count,
  percent: z.number().int().min(0).max(100),
  speed_mbps: z.number().nonnegative().max(100_000),
  eta_sec: count.nullable(),
  pair_index: count,
  pair_total: count,
  flood_wait_sec: count.nullable().default(null),
  /** Anonim sabab kodi (masalan `stage=channels error=TimeoutError`). */
  note: z.string().max(200).nullable().default(null),
});

export type ProgressPayload = z.infer<typeof progressSchema>;
export type SyncStatus = ProgressPayload & { updated_at: string; queued?: boolean };

const liveSchema = z.object({ chat_id: z.number().int(), message_id: z.number().int().positive() });
export type LiveRef = z.infer<typeof liveSchema>;

async function readJson(db: Database, key: string): Promise<unknown> {
  const [row] = await db.select().from(syncKv).where(eq(syncKv.key, key)).limit(1);
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

async function writeJson(db: Database, key: string, value: unknown): Promise<void> {
  const text = JSON.stringify(value);
  await db.insert(syncKv).values({ key, value: text }).onConflictDoUpdate({ target: syncKv.key, set: { value: text } });
}

export async function getSyncStatus(db: Database): Promise<SyncStatus | null> {
  const raw = (await readJson(db, SYNC_STATUS_KEY)) as Partial<SyncStatus> | null;
  const parsed = progressSchema.safeParse(raw);
  if (!parsed.success || typeof raw?.updated_at !== "string") return null;
  return { ...parsed.data, updated_at: raw.updated_at, ...(raw.queued ? { queued: true } : {}) };
}

export async function saveSyncStatus(db: Database, payload: ProgressPayload, now = new Date()): Promise<SyncStatus> {
  const status: SyncStatus = { ...payload, updated_at: now.toISOString() };
  await writeJson(db, SYNC_STATUS_KEY, status);
  return status;
}

const isActive = (s: SyncStatus, now: Date): boolean =>
  (s.state === "running" || s.state === "flood_wait") && now.getTime() - Date.parse(s.updated_at) < STALE_AFTER_MS;

/** Dispatch dan keyin: eski "Tugadi" ko'rinmasin. Ishlayotgan job holatiga tegilmaydi. */
export async function markSyncQueued(db: Database, now = new Date()): Promise<void> {
  const current = await getSyncStatus(db);
  if (current && isActive(current, now)) return;
  await writeJson(db, SYNC_STATUS_KEY, {
    ...progressSchema.parse({ state: "idle", done: 0, total: 0, failed: 0, percent: 0, speed_mbps: 0, eta_sec: null, pair_index: 0, pair_total: 0 }),
    updated_at: now.toISOString(),
    queued: true,
  });
}

export function progressBar(percent: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(percent / 10)));
  return "▓".repeat(filled) + "░".repeat(10 - filled);
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h} soat ${m} daq`;
  return m > 0 ? `${m} daq ${s} s` : `${s} s`;
}

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tashkent", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function headline(s: SyncStatus, now: Date): string {
  if ((s.state === "running" || s.state === "flood_wait") && !isActive(s, now)) return "⚠️ Aloqa yo'q — job to'xtagan bo'lishi mumkin";
  if (s.state === "running") return "🟢 Ishlayapti";
  if (s.state === "flood_wait") return `⏳ FloodWait ${s.flood_wait_sec ?? "?"}s`;
  if (s.state === "done") return "✅ Tugadi";
  if (s.state === "error") return "🔴 Xato";
  return s.queued ? "⏳ Ishga tushirildi — runner kutilmoqda" : "💤 Hozircha ish yo'q";
}

export function renderStatus(status: SyncStatus | null, now = new Date()): { text: string; reply_markup: InlineKeyboard } {
  const reply_markup = new InlineKeyboard().text("🔄 Yangilash", STATUS_REFRESH_DATA);
  const lines = ["📡 <b>Sinxronizatsiya holati</b>", ""];
  if (!status) {
    lines.push("💤 Hali ma'lumot yo'q. /sync bilan ishga tushiring.");
    return { text: lines.join("\n"), reply_markup };
  }
  const pair = status.pair_total > 1 ? ` · juftlik ${status.pair_index}/${status.pair_total}` : "";
  lines.push(headline(status, now) + pair);
  if (!status.queued) {
    const eta = status.eta_sec !== null && isActive(status, now) ? `~${formatDuration(status.eta_sec)}` : "—";
    lines.push(
      `${progressBar(status.percent)} ${status.percent}% (${status.done} / ${status.total})`,
      `❌ Xato: ${status.failed}`,
      `⚡ O'rtacha tezlik: ${status.speed_mbps.toFixed(1)} MB/s`,
      `⏱ Qoldi: ${eta}`,
    );
    if (status.note && status.state === "error") lines.push(`<code>${escapeHtml(status.note)}</code>`);
  }
  lines.push(`🕒 Yangilandi: ${clock.format(new Date(status.updated_at))} (Toshkent)`);
  return { text: lines.join("\n"), reply_markup };
}

export async function setLiveMessage(db: Database, ref: LiveRef): Promise<void> {
  await writeJson(db, SYNC_LIVE_KEY, ref);
}

/** Jonli xabarni joyida tahrirlaydi; xabar o'chirilgan bo'lsa manzilni unutadi. */
export async function updateLiveMessage(db: Database, api: Api, status: SyncStatus): Promise<void> {
  const ref = liveSchema.safeParse(await readJson(db, SYNC_LIVE_KEY));
  if (!ref.success) return;
  const view = renderStatus(status);
  try {
    await api.editMessageText(ref.data.chat_id, ref.data.message_id, view.text, { parse_mode: "HTML", reply_markup: view.reply_markup });
  } catch (error) {
    if (isNotModifiedError(error)) return;
    if (error instanceof Error && /message to edit not found|can't be edited|bot was blocked|chat not found/i.test(error.message)) {
      await db.delete(syncKv).where(eq(syncKv.key, SYNC_LIVE_KEY));
      return;
    }
    // vaqtinchalik xato (429 va h.k.) — keyingi progress yana urinadi
  }
}
