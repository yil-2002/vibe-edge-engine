import { escapeHtml, rawTelegramCall } from "../lib/telegram";
import type { Env } from "../types";

export interface ErrorContext {
  /** Xato yuz bergan joy, masalan `forwarder.flushAlbum`. */
  where: string;
  extra?: Record<string, unknown>;
}

export interface DescribedError {
  name: string;
  message: string;
  stack: string;
}

const THROTTLE_MS = 60_000;
const MAX_THROTTLE_ENTRIES = 200;
/** Bir izolyatsiya ichida bir xil xatoni 60 soniyada bir martadan ko'p yubormaymiz (log bo'roni bo'lmasin). */
const recentlyReported = new Map<string, number>();

export function describeError(error: unknown): DescribedError {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack ?? "" };
  }
  if (typeof error === "string") return { name: "Error", message: error, stack: "" };
  let message: string;
  try {
    message = JSON.stringify(error);
  } catch {
    message = String(error);
  }
  return { name: "NonError", message, stack: "" };
}

/**
 * Console (Cloudflare logs) uchun: bot token, chat/kanal ID, URL va uzun matnlarni yashiradi.
 * To'liq tafsilot faqat shaxsiy LOG_CHAT_ID ga boradi.
 */
export function redact(text: string, limit = 200): string {
  return text
    .replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, "<token>")
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/-?\d{5,}/g, "<id>")
    .slice(0, limit);
}

/** Stack ichidan loyiha fayliga ishora (`src/...ts:12:5`) ni topadi. */
export function locateSourceFrame(stack: string): string | null {
  const match = /((?:src|scripts)\/[\w./-]+\.ts):(\d+)(?::\d+)?/.exec(stack);
  return match ? `${match[1]}:${match[2]}` : null;
}

function safeJson(value: unknown, limit: number): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? "";
  } catch {
    text = String(value);
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** Claude Code ga to'g'ridan-to'g'ri berish mumkin bo'lgan tuzatish prompti. */
export function buildFixPrompt(error: DescribedError, context: ErrorContext): string {
  const frame = locateSourceFrame(error.stack);
  const lines = [
    `VibeEdge Engine (Cloudflare Worker, Hono + grammY + Drizzle/D1) da production xatosi.`,
    `Joy: ${context.where}${frame ? ` (${frame})` : ""}`,
    `Xato: ${error.name}: ${error.message}`,
  ];
  if (context.extra && Object.keys(context.extra).length > 0) {
    lines.push(`Kontekst: ${safeJson(context.extra, 600)}`);
  }
  lines.push(
    `Vazifa: ${frame ?? context.where} ni o'qib, ildiz sababini top va minimal tuzatish kiriting.`,
    `Cheklovlar: 10ms CPU limit (faqat I/O), media qayta yuklanmasin (copyMessage/forwardMessage), any ishlatmang.`,
    `Tuzatishdan keyin: npm run typecheck && npm test.`,
  );
  return lines.join("\n");
}

export interface FormattedReport {
  text: string;
  parseMode: "HTML" | null;
}

const TELEGRAM_TEXT_LIMIT = 4096;

/** HTML hisobot; escaping tufayli limitdan oshsa — oddiy matnga tushadi (teglar buzilmasin). */
export function formatErrorReport(error: DescribedError, context: ErrorContext): FormattedReport {
  const stack = error.stack.split("\n").slice(0, 8).join("\n").slice(0, 1200);
  const message = error.message.slice(0, 500);
  const prompt = buildFixPrompt(error, context).slice(0, 1800);

  const html = [
    `🚨 <b>${escapeHtml(error.name.slice(0, 80))}</b> — <code>${escapeHtml(context.where)}</code>`,
    `<b>Sabab:</b> ${escapeHtml(message)}`,
    stack ? `<pre>${escapeHtml(stack)}</pre>` : "",
    `<b>🛠 Claude Code uchun tuzatish prompti:</b>`,
    `<pre>${escapeHtml(prompt)}</pre>`,
  ]
    .filter(Boolean)
    .join("\n");
  if (html.length <= TELEGRAM_TEXT_LIMIT) return { text: html, parseMode: "HTML" };

  const plain = [`🚨 ${error.name}: ${context.where}`, `Sabab: ${message}`, stack, "🛠 Tuzatish prompti:", prompt]
    .filter(Boolean)
    .join("\n");
  return { text: plain.slice(0, TELEGRAM_TEXT_LIMIT), parseMode: null };
}

/** Test uchun: izolyatsiya xotirasini tozalaydi (yangi izolyatsiya simulyatsiyasi). */
export function resetThrottleForTests(): void {
  recentlyReported.clear();
}

/** FNV-1a 32-bit (crypto.subtle siz, arzon) — hex satr. */
export function fnv1a32Hex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const KV_THROTTLE_TTL_SEC = 600;

function shouldReportLocal(key: string, now: number): boolean {
  const last = recentlyReported.get(key);
  if (last !== undefined && now - last < THROTTLE_MS) return false;
  if (recentlyReported.size >= MAX_THROTTLE_ENTRIES) recentlyReported.clear();
  recentlyReported.set(key, now);
  return true;
}

/** Avval izolyatsiya xotirasi, so'ng KV (izolyatsiyalar orasida, 10 daqiqa). KV xatosi yuborishni to'smaydi. */
async function shouldReport(env: Env, key: string, now: number): Promise<boolean> {
  if (!shouldReportLocal(key, now)) return false;
  try {
    const kvKey = `logthrottle:${fnv1a32Hex(key)}`;
    if ((await env.ALBUM_KV.get(kvKey)) !== null) return false;
    await env.ALBUM_KV.put(kvKey, "1", { expirationTtl: KV_THROTTLE_TTL_SEC });
  } catch {
    // KV xatosi — baribir hisobot yuboramiz.
  }
  return true;
}

/**
 * Kutilmagan xatoni `LOG_CHAT_ID` ga Self-Healing prompt bilan yuboradi. Hech qachon throw qilmaydi.
 */
export async function reportError(env: Env, error: unknown, context: ErrorContext): Promise<void> {
  const described = describeError(error);
  // Console ga faqat xato turi va kod joyi — xabar matni (ID / foydalanuvchi matni bo'lishi mumkin) yozilmaydi.
  const frame = locateSourceFrame(described.stack);
  console.error(`[${context.where}] ${redact(described.name, 80)}${frame ? ` @ ${frame}` : ""}`);

  if (!env.BOT_TOKEN || !env.LOG_CHAT_ID) return;
  if (!(await shouldReport(env, `${context.where}|${described.message}`, Date.now()))) return;

  const report = formatErrorReport(described, context);
  try {
    const result = await rawTelegramCall(
      env.BOT_TOKEN,
      "sendMessage",
      {
        chat_id: env.LOG_CHAT_ID,
        text: report.text,
        ...(report.parseMode ? { parse_mode: report.parseMode } : {}),
        link_preview_options: { is_disabled: true },
      },
      { maxRetries: 2, maxRetryAfterSec: 10 },
    );
    if (!result.ok) console.error(`[logger] LOG_CHAT_ID ga yuborilmadi: ${redact(String(result.description ?? result.error_code))}`);
  } catch (sendError) {
    console.error("[logger] Telegram ga ulanib bo'lmadi", redact(describeError(sendError).name, 80));
  }
}
