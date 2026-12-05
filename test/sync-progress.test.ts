import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Api, Bot } from "grammy";
import type { Update } from "grammy/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAdminHandlers } from "../src/bot/admin";
import { getDb } from "../src/db";
import app from "../src/index";
import { adminAuthKey } from "../src/services/admin-auth";
import { saveSyncState } from "../src/services/sync";
import {
  getSyncStatus,
  markSyncQueued,
  progressBar,
  renderStatus,
  saveSyncStatus,
  setLiveMessage,
  type SyncStatus,
} from "../src/services/sync-progress";
import type { AppDeps, Env } from "../src/types";

const SECRET = "internal-secret";
const USER = 42;

afterEach(() => vi.restoreAllMocks());

/** Haqiqiy migratsiyalar bilan D1 ga o'xshash qatlam. */
function makeD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of ["0000_init", "0001_sync_status"]) {
    const ddl = readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url).pathname, "utf8");
    for (const statement of ddl.split("--> statement-breakpoint")) if (statement.trim()) sqlite.exec(statement);
  }
  const prepare = (sql: string) => {
    const bound = (params: unknown[]) => ({
      run: async () => (sqlite.prepare(sql).run(...(params as never[])), { success: true }),
      all: async () => ({ results: sqlite.prepare(sql).all(...(params as never[])) }),
      raw: async () => {
        const statement = sqlite.prepare(sql);
        statement.setReturnArrays(true);
        return statement.all(...(params as never[]));
      },
    });
    return { ...bound([]), bind: (...params: unknown[]) => bound(params) };
  };
  return { prepare } as unknown as D1Database;
}

function makeKv() {
  const store = new Map<string, string>();
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
  };
  return { kv: kv as unknown as KVNamespace, store };
}

const running = {
  state: "running" as const,
  done: 24,
  total: 50,
  failed: 2,
  percent: 48,
  speed_mbps: 3.2,
  eta_sec: 250,
  pair_index: 1,
  pair_total: 3,
  flood_wait_sec: null,
  note: null,
};

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
const auth = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };

describe("ko'rinish", () => {
  const now = new Date("2026-12-05T09:00:00Z");
  const status = (extra: Partial<SyncStatus> = {}): SyncStatus => ({ ...running, updated_at: now.toISOString(), ...extra });

  it("progress bar, xato, tezlik, qolgan vaqt, yangilanish vaqti va tugma", () => {
    expect(progressBar(48)).toBe("▓▓▓▓▓░░░░░");
    const view = renderStatus(status(), now);
    for (const part of ["🟢 Ishlayapti", "juftlik 1/3", "▓▓▓▓▓░░░░░ 48% (24 / 50)", "Xato: 2", "3.2 MB/s", "~4 daq 10 s", "14:00:00"]) {
      expect(view.text).toContain(part);
    }
    expect(view.reply_markup.inline_keyboard).toEqual([[{ text: "🔄 Yangilash", callback_data: "st:refresh" }]]);
  });

  it("holatlar: floodwait, tugadi, xato, uzilgan, ma'lumot yo'q", () => {
    expect(renderStatus(status({ state: "flood_wait", flood_wait_sec: 42 }), now).text).toContain("⏳ FloodWait 42s");
    expect(renderStatus(status({ state: "done" }), now).text).toContain("✅ Tugadi");
    const error = renderStatus(status({ state: "error", note: "stage=<x>" }), now).text;
    expect(error).toContain("🔴 Xato");
    expect(error).toContain("stage=&lt;x&gt;");
    expect(renderStatus(status(), new Date(now.getTime() + 10 * 60_000)).text).toContain("Aloqa yo'q");
    expect(renderStatus(null, now).text).toContain("Hali ma'lumot yo'q");
  });
});

describe("POST /internal/sync/progress", () => {
  function setup() {
    const DB = makeD1();
    return { env: { DB, INTERNAL_API_SECRET: SECRET, BOT_TOKEN: "123:test" } as unknown as Env, db: getDb(DB) };
  }
  const post = (env: Env, body: unknown, headers: Record<string, string> = auth) =>
    app.request("/internal/sync/progress", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }, env, ctx);

  it("Bearer siz — 401, yaroqsiz — 400, katta — 413", async () => {
    const { env, db } = setup();
    expect((await post(env, running, {})).status).toBe(401);
    expect((await post(env, { state: "boom" })).status).toBe(400);
    expect((await post(env, "x".repeat(5000))).status).toBe(413);
    expect(await getSyncStatus(db)).toBeNull();
  });

  it("saqlaydi (updated_at bilan) va jonli xabarni tahrirlaydi", async () => {
    const { env, db } = setup();
    await setLiveMessage(db, { chat_id: USER, message_id: 7 });
    // grammY o'z fetch ini ishlatadi — tarmoqqa chiqmaslik uchun metodning o'zi almashtiriladi.
    const edit = vi.spyOn(Api.prototype, "editMessageText").mockResolvedValue(true);
    expect((await post(env, running)).status).toBe(200);
    await Promise.all(pending);
    expect(await getSyncStatus(db)).toMatchObject({ done: 24, total: 50, updated_at: expect.any(String) });
    expect(edit).toHaveBeenCalledWith(USER, 7, expect.stringContaining("48% (24 / 50)"), expect.anything());
  });

  it("navbatga qo'yish ishlayotgan job holatini o'chirmaydi", async () => {
    const { db } = setup();
    await saveSyncStatus(db, running);
    await markSyncQueued(db);
    expect((await getSyncStatus(db))?.done).toBe(24);
    await saveSyncStatus(db, { ...running, state: "done" });
    await markSyncQueued(db);
    expect(await getSyncStatus(db)).toMatchObject({ state: "idle", queued: true, done: 0 });
  });
});

describe("yiqilgan postlar ro'yxati", () => {
  it("qo'shadi, o'chiradi, 3-urinishda voz kechadi; checkpoint orqaga ketmaydi", async () => {
    const { kv } = makeKv();
    const now = new Date();
    await saveSyncState(kv, { "-1": 10 }, now, { "-1": { add: [7, 8] } });
    await saveSyncState(kv, { "-1": 10 }, now, { "-1": { add: [7], remove: [8] } });
    expect((await saveSyncState(kv, { "-1": 5 }, now)).failed).toEqual({ "-1": { "7": 2 } });
    const state = await saveSyncState(kv, { "-1": 11 }, now, { "-1": { add: [7] } });
    expect(state.failed).toBeUndefined();
    expect(state.last_message_id).toEqual({ "-1": 11 });
  });

  it("GET ro'yxatni massiv qilib, imkoniyat sarlavhasi bilan beradi", async () => {
    const { kv } = makeKv();
    await saveSyncState(kv, { "-1": 10 }, new Date(), { "-1": { add: [7] } });
    const res = await app.request("/internal/sync/state", { headers: auth }, { ALBUM_KV: kv, INTERNAL_API_SECRET: SECRET } as unknown as Env, ctx);
    expect(res.headers.get("x-sync-features")).toBe("failed");
    expect(((await res.json()) as { failed: unknown }).failed).toEqual({ "-1": [7] });
  });
});

describe("/status buyrug'i", () => {
  const botInfo = { id: 1, is_bot: true, first_name: "bot", username: "test_bot" } as Bot["botInfo"];
  const from = { id: USER, is_bot: false, first_name: "U" };
  const chat = { id: USER, type: "private" as const, first_name: "U" };

  async function setup(authorized: boolean) {
    const { kv, store } = makeKv();
    if (authorized) store.set(adminAuthKey(USER), "1");
    const db = getDb(makeD1());
    await saveSyncStatus(db, running);
    const calls: { method: string; payload: Record<string, unknown> }[] = [];
    const bot = new Bot("123:test", { botInfo });
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: method === "sendMessage" ? { message_id: 55 } : true } as never;
    });
    registerAdminHandlers(bot, { env: { ALBUM_KV: kv }, db, waitUntil: () => undefined, origin: "https://w.test" } as unknown as AppDeps);
    return { bot, db, calls };
  }

  const command: Update = {
    update_id: 1,
    message: { message_id: 1, date: 0, text: "/status", from, chat, entities: [{ type: "bot_command", offset: 0, length: 7 }] },
  };

  it("admin emasga holat ko'rsatilmaydi", async () => {
    const t = await setup(false);
    await t.bot.handleUpdate(command);
    expect(String(t.calls[0]?.payload.text)).toMatch(/\/auth/);
  });

  it("holatni yuboradi va 🔄 Yangilash o'sha xabarni tahrirlaydi", async () => {
    const t = await setup(true);
    await t.bot.handleUpdate(command);
    expect(String(t.calls[0]?.payload.text)).toContain("48% (24 / 50)");
    await saveSyncStatus(t.db, { ...running, done: 30, percent: 60 });
    await t.bot.handleUpdate({
      update_id: 2,
      callback_query: { id: "c", from, chat_instance: "x", data: "st:refresh", message: { message_id: 55, date: 0, chat, text: "old" } },
    } as Update);
    const edit = t.calls.find((c) => c.method === "editMessageText");
    expect(String(edit?.payload.text)).toContain("60% (30 / 50)");
  });
});
