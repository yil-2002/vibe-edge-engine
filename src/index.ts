import { BotError, InputFile } from "grammy";
import type { Update } from "grammy/types";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { createApi, createBot } from "./bot/bot";
import { getDb } from "./db";
import { handleMcpRequest } from "./mcp/server";
import { markUpdateSeen } from "./lib/dedup";
import { isValidBearer, isValidWebhookSecret, verifyQstashSignature } from "./lib/security";
import { ingestPayloadSchema } from "./shared/radar";
import { AlbumNotReadyError, flushAlbum } from "./services/forwarder";
import { runHealthChecks } from "./services/health";
import { ingestRadarItems, pruneRadarItems } from "./services/ingest";
import { describeError, redact, reportError } from "./services/logger";
import { failedIds, getSyncMap, getSyncState, MAX_SYNC_STATE_BYTES, saveSyncState, syncStatePayloadSchema } from "./services/sync";
import { MAX_PROGRESS_BYTES, progressSchema, saveSyncStatus, updateLiveMessage } from "./services/sync-progress";
import { buildVaultPackage, VaultNotFoundError } from "./services/vault";
import type { AppDeps, HonoEnv } from "./types";

const app = new Hono<HonoEnv>();

/** QStash callback tanalari kichik (bir necha yuz bayt). */
const MAX_QSTASH_BYTES = 16 * 1024;

/** QStash dan keladigan callback lar — imzo (HMAC JWT, URL + tana xeshi) bilan himoyalanadi. */
const QSTASH_PATHS = new Set(["/api/flush-album", "/api/build-job"]);

function makeDeps(c: Context<HonoEnv>): AppDeps {
  return {
    env: c.env,
    db: getDb(c.env.DB),
    origin: new URL(c.req.url).origin,
    waitUntil: (promise) => c.executionCtx.waitUntil(promise.catch((e: unknown) => console.error("[waitUntil]", redact(describeError(e).name, 80)))),
  };
}

const buildJobSchema = z.object({
  vaultId: z.number().int().positive(),
  chatId: z.number().int(),
});

const flushAlbumSchema = z.object({
  sourceChatId: z.string().regex(/^-?\d{1,20}$/),
  mediaGroupId: z.string().min(1).max(64),
});

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

app.get("/", (c) => c.json({ ok: true, name: "vibe-edge-engine" }));

/** Ochiq health: faqat D1 `SELECT 1` (qisqa timeout), tashqi xizmat yo'q, ichki ma'lumot chiqarilmaydi. */
app.get("/health", async (c) => {
  const ok = await Promise.race([
    c.env.DB.prepare("SELECT 1").first().then(() => true, () => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
  ]);
  return c.json({ ok, name: "vibe-edge-engine", time: new Date().toISOString() }, ok ? 200 : 503);
});

app.post("/webhook", async (c) => {
  if (!isValidWebhookSecret(c.req.header("X-Telegram-Bot-Api-Secret-Token"), c.env.WEBHOOK_SECRET)) {
    return c.json({ ok: false, error: "unauthorized" }, 401);
  }

  let update: Update;
  try {
    update = await c.req.json<Update>();
  } catch {
    return c.json({ ok: false, error: "invalid json" }, 400);
  }
  if (typeof update.update_id !== "number") return c.json({ ok: false, error: "invalid update" }, 400);
  if (!markUpdateSeen(update.update_id)) return c.json({ ok: true, duplicate: true });

  const deps = makeDeps(c);
  try {
    const bot = await createBot(deps);
    await bot.handleUpdate(update);
  } catch (error) {
    const original = error instanceof BotError ? error.error : error;
    deps.waitUntil(
      reportError(c.env, original, {
        where: "webhook",
        extra: { update_id: update.update_id, kinds: Object.keys(update).filter((k) => k !== "update_id") },
      }),
    );
  }
  // Telegram qayta yubormasligi uchun doim 200 — xato logga ketdi.
  return c.json({ ok: true });
});

app.use("/api/*", async (c, next) => {
  if (QSTASH_PATHS.has(c.req.path)) {
    const signature = c.req.header("Upstash-Signature");
    if (!signature || Number(c.req.header("Content-Length") ?? "0") > MAX_QSTASH_BYTES) {
      return c.json({ ok: false, error: "invalid signature" }, 401);
    }
    const body = await c.req.text();
    const verified = await verifyQstashSignature({
      signature,
      signingKeys: [c.env.QSTASH_CURRENT_SIGNING_KEY, c.env.QSTASH_NEXT_SIGNING_KEY],
      url: `${new URL(c.req.url).origin}${c.req.path}`,
      body,
    });
    if (!verified) return c.json({ ok: false, error: "invalid signature" }, 401);
    return next();
  }
  if (!isValidBearer(c.req.header("Authorization"), c.env.INTERNAL_API_SECRET)) {
    return c.json({ ok: false, error: "unauthorized" }, 401);
  }
  return next();
});

app.post("/api/flush-album", async (c) => {
  const parsed = flushAlbumSchema.safeParse(parseJsonSafe(await c.req.text()));
  if (!parsed.success) return c.json({ ok: false, error: "invalid payload" }, 400);

  const deps = makeDeps(c);
  try {
    const outcome = await flushAlbum(deps, createApi(c.env.BOT_TOKEN), parsed.data);
    return c.json({ ok: true, outcome });
  } catch (error) {
    if (error instanceof AlbumNotReadyError) return c.json({ ok: false, retry: true }, 503);
    deps.waitUntil(reportError(c.env, error, { where: "api.flush-album", extra: parsed.data }));
    return c.json({ ok: false, error: "flush failed" }, 500);
  }
});

app.post("/api/build-job", async (c) => {
  const parsed = buildJobSchema.safeParse(parseJsonSafe(await c.req.text()));
  if (!parsed.success) return c.json({ ok: false, error: "invalid payload" }, 400);

  const { vaultId, chatId } = parsed.data;
  const deps = makeDeps(c);
  const api = createApi(c.env.BOT_TOKEN);
  try {
    const pkg = await buildVaultPackage(deps, vaultId);
    await api.sendDocument(chatId, new InputFile(new TextEncoder().encode(pkg.markdown), pkg.filename), {
      caption: `📦 ${pkg.filename}\nRadar: ${pkg.radarCount} ta · AI: ${pkg.usedAi ? "✅" : "⚠️ fallback"}`,
    });
    return c.json({ ok: true });
  } catch (error) {
    const message =
      error instanceof VaultNotFoundError ? `❌ ${error.message}` : "❌ Paket yaratishda xato. Tafsilot logda.";
    if (!(error instanceof VaultNotFoundError)) {
      deps.waitUntil(reportError(c.env, error, { where: "api.build-job", extra: { vaultId } }));
    }
    try {
      await api.sendMessage(chatId, message);
    } catch (notifyError) {
      deps.waitUntil(reportError(c.env, notifyError, { where: "api.build-job.notify", extra: { vaultId } }));
    }
    // QStash qayta urinmasin (retries=0): AI chaqiruvini takrorlab xarajat qilmaymiz.
    return c.json({ ok: false }, 200);
  }
});

/** 25 element × 8k llms.txt + metama'lumot uchun yetarli; undan kattasi CPU limitni xavf ostiga qo'yadi. */
const MAX_INGEST_BYTES = 512 * 1024;

app.post("/api/ingest", async (c) => {
  const declared = Number(c.req.header("Content-Length") ?? "0");
  if (declared > MAX_INGEST_BYTES) return c.json({ ok: false, error: "payload too large" }, 413);
  const raw = await c.req.text();
  if (raw.length > MAX_INGEST_BYTES) return c.json({ ok: false, error: "payload too large" }, 413);

  const parsed = ingestPayloadSchema.safeParse(parseJsonSafe(raw));
  if (!parsed.success) {
    return c.json({ ok: false, error: "invalid payload", issues: parsed.error.issues.slice(0, 10) }, 400);
  }
  const deps = makeDeps(c);
  const result = await ingestRadarItems(deps, parsed.data.items);
  return c.json({ ok: true, ...result });
});

const pruneSchema = z.object({
  older_than_days: z.number().int().min(7).max(365).default(30),
  limit: z.number().int().min(1).max(200).default(100),
});
const MAX_PRUNE_BYTES = 4 * 1024;

app.post("/api/prune", async (c) => {
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_PRUNE_BYTES) {
    return c.json({ ok: false, error: "payload too large" }, 413);
  }
  const raw = await c.req.text();
  if (raw.length > MAX_PRUNE_BYTES) return c.json({ ok: false, error: "payload too large" }, 413);
  const parsed = pruneSchema.safeParse(raw.trim() === "" ? {} : parseJsonSafe(raw));
  if (!parsed.success) return c.json({ ok: false, error: "invalid payload" }, 400);
  const result = await pruneRadarItems(makeDeps(c), {
    olderThanDays: parsed.data.older_than_days,
    limit: parsed.data.limit,
  });
  return c.json({ ok: true, ...result });
});

/** Kanal sinxronizatori (GitHub Actions) checkpoint lari — Bearer INTERNAL_API_SECRET. */
app.use("/internal/*", async (c, next) => {
  if (!isValidBearer(c.req.header("Authorization"), c.env.INTERNAL_API_SECRET)) {
    return c.json({ ok: false, error: "unauthorized" }, 401);
  }
  return next();
});

app.get("/internal/health", async (c) => {
  const report = await runHealthChecks(c.env);
  return c.json(report, report.ok ? 200 : 503);
});

app.get("/internal/sync/state", async (c) => {
  const [state, map] = await Promise.all([getSyncState(c.env.ALBUM_KV), getSyncMap(c.env.ALBUM_KV)]);
  // Runner yiqilgan postlar ro'yxati saqlanishini shu sarlavhadan biladi.
  c.header("X-Sync-Features", "failed");
  return c.json({ ...state, ...(state.failed ? { failed: failedIds(state.failed) } : {}), map });
});

app.post("/internal/sync/state", async (c) => {
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_SYNC_STATE_BYTES) {
    return c.json({ ok: false, error: "payload too large" }, 413);
  }
  const raw = await c.req.text();
  if (raw.length > MAX_SYNC_STATE_BYTES) return c.json({ ok: false, error: "payload too large" }, 413);
  const parsed = syncStatePayloadSchema.safeParse(parseJsonSafe(raw));
  if (!parsed.success) return c.json({ ok: false, error: "invalid payload" }, 400);
  const state = await saveSyncState(c.env.ALBUM_KV, parsed.data.last_message_id, new Date(), parsed.data.failed);
  return c.json({ ok: true, ...state });
});

/** Jonli holat: D1 ga yoziladi va botdagi jonli xabar fonda yangilanadi. */
app.post("/internal/sync/progress", async (c) => {
  if (Number(c.req.header("Content-Length") ?? "0") > MAX_PROGRESS_BYTES) {
    return c.json({ ok: false, error: "payload too large" }, 413);
  }
  const raw = await c.req.text();
  if (raw.length > MAX_PROGRESS_BYTES) return c.json({ ok: false, error: "payload too large" }, 413);
  const parsed = progressSchema.safeParse(parseJsonSafe(raw));
  if (!parsed.success) return c.json({ ok: false, error: "invalid payload" }, 400);

  const deps = makeDeps(c);
  const status = await saveSyncStatus(deps.db, parsed.data);
  deps.waitUntil(updateLiveMessage(deps.db, createApi(c.env.BOT_TOKEN), status));
  return c.json({ ok: true });
});

/** Remote MCP (Claude Code): Bearer INTERNAL_API_SECRET, stateless Streamable HTTP. */
app.all("/mcp", async (c) => {
  if (!isValidBearer(c.req.header("Authorization"), c.env.INTERNAL_API_SECRET)) {
    return c.json({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" }, id: null }, 401);
  }
  return handleMcpRequest(makeDeps(c), c.req.raw);
});

app.notFound((c) => c.json({ ok: false, error: "not found" }, 404));

app.onError((error, c) => {
  c.executionCtx.waitUntil(reportError(c.env, error, { where: `http ${c.req.method} ${c.req.path}` }));
  return c.json({ ok: false, error: "internal error" }, 500);
});

export default app;
