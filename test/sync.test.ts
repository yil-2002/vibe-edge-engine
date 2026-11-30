import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAdminHandlers, SYNC_STARTED_TEXT } from "../src/bot/admin";
import app from "../src/index";
import { adminAuthKey } from "../src/services/admin-auth";
import {
  addSyncPair,
  getSyncMap,
  getSyncState,
  parseChatRef,
  removeSyncPair,
  saveSyncState,
  SYNC_MAP_KEY,
  SYNC_STATE_KEY,
  syncWizardKey,
  triggerGithubSync,
} from "../src/services/sync";
import type { AppDeps, Env } from "../src/types";

const SECRET = "internal-secret";
const USER = 42;

function makeKv() {
  const store = new Map<string, string>();
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
  };
  return { kv: kv as unknown as KVNamespace, store };
}

const ctx = {
  waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined),
  passThroughOnException: () => undefined,
  props: {},
} as Partial<ExecutionContext> as ExecutionContext;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sync holati (KV)", () => {
  it("bo'sh yoki buzilgan qiymat — {}", async () => {
    const { kv, store } = makeKv();
    expect(await getSyncState(kv)).toEqual({});
    store.set(SYNC_STATE_KEY, "not-json");
    expect(await getSyncState(kv)).toEqual({});
    store.set(SYNC_STATE_KEY, "[1,2]");
    expect(await getSyncState(kv)).toEqual({});
  });

  it("birlashtiradi va checkpoint ni orqaga surmaydi", async () => {
    const { kv } = makeKv();
    await saveSyncState(kv, { "-1001": 10, "-1002": 5 });
    const state = await saveSyncState(kv, { "-1001": 7, "-1003": 1 }, new Date("2026-01-01T00:00:00Z"));
    expect(state).toEqual({
      last_message_id: { "-1001": 10, "-1002": 5, "-1003": 1 },
      updated_at: "2026-01-01T00:00:00.000Z",
    });
  });
});

describe("/internal/sync/state HTTP", () => {
  function env() {
    const { kv, store } = makeKv();
    return { env: { ALBUM_KV: kv, INTERNAL_API_SECRET: SECRET } as Partial<Env> as Env, store };
  }
  const auth = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };

  it("Bearer siz yoki noto'g'ri Bearer — 401", async () => {
    const { env: e } = env();
    expect((await app.request("/internal/sync/state", {}, e, ctx)).status).toBe(401);
    const wrong = await app.request("/internal/sync/state", { headers: { Authorization: "Bearer x" } }, e, ctx);
    expect(wrong.status).toBe(401);
    const post = await app.request("/internal/sync/state", { method: "POST", body: "{}" }, e, ctx);
    expect(post.status).toBe(401);
  });

  it("GET bo'sh holatda faqat bo'sh map qaytaradi", async () => {
    const { env: e } = env();
    const res = await app.request("/internal/sync/state", { headers: auth }, e, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ map: [] });
  });

  it("GET kanallar ro'yxatini (map) qaytaradi", async () => {
    const { env: e, store } = env();
    store.set(SYNC_MAP_KEY, JSON.stringify([{ source: -1001, target: "me" }, { source: -1002, target: -1003, label: "A" }]));
    const got = (await (await app.request("/internal/sync/state", { headers: auth }, e, ctx)).json()) as { map: unknown };
    expect(got.map).toEqual([{ source: -1001, target: "me" }, { source: -1002, target: -1003, label: "A" }]);
  });

  it("POST saqlaydi, GET qaytaradi", async () => {
    const { env: e, store } = env();
    const body = JSON.stringify({ last_message_id: { "-1001234567890": 321 } });
    const res = await app.request("/internal/sync/state", { method: "POST", body, headers: auth }, e, ctx);
    expect(res.status).toBe(200);
    expect(JSON.parse(store.get(SYNC_STATE_KEY) ?? "{}").last_message_id).toEqual({ "-1001234567890": 321 });

    const got = (await (await app.request("/internal/sync/state", { headers: auth }, e, ctx)).json()) as {
      last_message_id: Record<string, number>;
    };
    expect(got.last_message_id).toEqual({ "-1001234567890": 321 });
  });

  it("yaroqsiz tana — 400, juda katta — 413", async () => {
    const { env: e, store } = env();
    for (const body of ["nope", "{}", '{"last_message_id":{"abc":1}}', '{"last_message_id":{"-1":-5}}']) {
      const res = await app.request("/internal/sync/state", { method: "POST", body, headers: auth }, e, ctx);
      expect(res.status).toBe(400);
    }
    const huge = await app.request("/internal/sync/state", { method: "POST", body: "x".repeat(20_000), headers: auth }, e, ctx);
    expect(huge.status).toBe(413);
    expect(store.has(SYNC_STATE_KEY)).toBe(false);
  });
});

describe("triggerGithubSync", () => {
  it("sozlanmagan bo'lsa fetch chaqirilmaydi", async () => {
    const fetchFn = vi.fn();
    expect(await triggerGithubSync({}, fetchFn)).toEqual({ ok: false, reason: "not_configured" });
    expect(await triggerGithubSync({ GITHUB_PAT: "t", GITHUB_REPO: "bad repo/../x" }, fetchFn)).toEqual({
      ok: false,
      reason: "not_configured",
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("to'g'ri dispatch so'rovi yuboradi", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    expect(await triggerGithubSync({ GITHUB_PAT: "pat", GITHUB_REPO: "user/anim-studio" }, fetchFn)).toEqual({ ok: true });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.github.com/repos/user/anim-studio/dispatches");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer pat");
    expect(JSON.parse(String(init.body))).toEqual({ event_type: "tg_sync" });
  });

  it("HTTP xato statusini qaytaradi", async () => {
    const fetchFn = vi.fn(async () => new Response("no", { status: 404 }));
    expect(await triggerGithubSync({ GITHUB_PAT: "p", GITHUB_REPO: "u/r" }, fetchFn)).toEqual({
      ok: false,
      reason: "http_error",
      status: 404,
      repo: "u/r",
    });
  });
});

describe("/sync buyrug'i", () => {
  const botInfo = {
    id: 1,
    is_bot: true,
    first_name: "bot",
    username: "test_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as Bot["botInfo"];

  async function run(authorized: boolean, envExtra: Partial<Env>) {
    const { kv, store } = makeKv();
    if (authorized) store.set(adminAuthKey(USER), "1");
    const replies: string[] = [];
    const bot = new Bot("123:test", { botInfo });
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === "sendMessage") replies.push(String((payload as { text: string }).text));
      return { ok: true, result: true } as never;
    });
    const deps = {
      env: { ALBUM_KV: kv, ...envExtra },
      db: {},
      waitUntil: () => undefined,
      origin: "https://w.example.dev",
    } as unknown as AppDeps;
    registerAdminHandlers(bot, deps);
    const update: Update = {
      update_id: 1,
      message: {
        message_id: 1,
        date: 0,
        text: "/sync",
        from: { id: USER, is_bot: false, first_name: "U" },
        chat: { id: USER, type: "private", first_name: "U" },
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    };
    await bot.handleUpdate(update);
    return replies;
  }

  it("avtorizatsiyasiz — dispatch yo'q", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const replies = await run(false, { GITHUB_PAT: "p", GITHUB_REPO: "u/r" });
    expect(replies[0]).toMatch(/\/auth/);
    expect(spy).not.toHaveBeenCalled();
  });

  it("admin — dispatch va tasdiq xabari", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const replies = await run(true, { GITHUB_PAT: "p", GITHUB_REPO: "u/r" });
    expect(spy).toHaveBeenCalledOnce();
    expect(replies).toEqual([SYNC_STARTED_TEXT]);
  });

  it("sozlanmagan bo'lsa ogohlantiradi", async () => {
    const replies = await run(true, {});
    expect(replies[0]).toMatch(/GITHUB_PAT/);
  });
});

describe("kanallar ro'yxati (sync:map)", () => {
  it("parseChatRef: link, -100 ID, yaroqsiz", () => {
    expect(parseChatRef("https://t.me/c/1234567890/55")).toBe(-1001234567890);
    expect(parseChatRef("t.me/c/1234567890/12/55")).toBe(-1001234567890);
    expect(parseChatRef(" -1001234567890 ")).toBe(-1001234567890);
    expect(parseChatRef("1234567890")).toBeNull();
    expect(parseChatRef("https://t.me/durov")).toBeNull();
    expect(parseChatRef("-0")).toBeNull();
  });

  it("qo'shish, takror/bir xil rad etiladi, o'chirish", async () => {
    const { kv, store } = makeKv();
    expect((await addSyncPair(kv, { source: -1001, target: "me", label: "Kanal" })).ok).toBe(true);
    expect(await addSyncPair(kv, { source: -1001, target: "me" })).toEqual({ ok: false, reason: "duplicate" });
    expect(await addSyncPair(kv, { source: -1001, target: -1001 })).toEqual({ ok: false, reason: "same" });
    await addSyncPair(kv, { source: -1001, target: -1002 });
    expect(await removeSyncPair(kv, "-1001:me")).toEqual([{ source: -1001, target: -1002 }]);
    store.set(SYNC_MAP_KEY, "garbage");
    expect(await getSyncMap(kv)).toEqual([]);
  });
});

describe("/channels wizard", () => {
  const botInfo = {
    id: 1,
    is_bot: true,
    first_name: "bot",
    username: "test_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
  } as Bot["botInfo"];
  const from = { id: USER, is_bot: false, first_name: "U" };
  const chat = { id: USER, type: "private" as const, first_name: "U" };

  function setup() {
    const { kv, store } = makeKv();
    store.set(adminAuthKey(USER), "1");
    const calls: { method: string; payload: Record<string, unknown> }[] = [];
    const bot = new Bot("123:test", { botInfo });
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: true } as never;
    });
    const deps = { env: { ALBUM_KV: kv }, db: {}, waitUntil: () => undefined, origin: "https://w" } as unknown as AppDeps;
    registerAdminHandlers(bot, deps);
    let n = 0;
    const text = (t: string) =>
      bot.handleUpdate({
        update_id: ++n,
        message: {
          message_id: n,
          date: 0,
          text: t,
          from,
          chat,
          ...(t.startsWith("/") ? { entities: [{ type: "bot_command" as const, offset: 0, length: t.split(" ")[0]!.length }] } : {}),
        },
      });
    const press = (data: string) =>
      bot.handleUpdate({
        update_id: ++n,
        callback_query: {
          id: String(n),
          from,
          chat_instance: "x",
          data,
          message: { message_id: 1, date: 0, chat, text: "menu" },
        },
      } as Update);
    const texts = () => calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
    return { store, kv, calls, text, press, texts };
  }

  it("link → Saved Messages oqimi saqlaydi", async () => {
    const t = setup();
    await t.text("/channels");
    expect(t.texts()[0]).toMatch(/Hozircha juftlik yo'q/);
    await t.press("ch:add");
    expect(t.store.has(syncWizardKey(USER))).toBe(true);
    await t.text("https://t.me/c/1234567890/55");
    expect(t.texts().at(-1)).toMatch(/-1001234567890/);
    await t.press("ch:tgt:me");
    expect(await getSyncMap(t.kv)).toEqual([{ source: -1001234567890, target: "me" }]);
    expect(t.store.has(syncWizardKey(USER))).toBe(false);
    expect(t.texts().some((x) => x.startsWith("✅ Saqlandi"))).toBe(true);
  });

  it("forward manba + ID qabul qiluvchi; o'chirish tugmasi", async () => {
    const t = setup();
    await t.press("ch:add");
    await t.text("-1009");
    await t.text("-1008");
    expect(await getSyncMap(t.kv)).toEqual([{ source: -1009, target: -1008 }]);
    await t.press("ch:del:-1009:-1008");
    expect(await getSyncMap(t.kv)).toEqual([]);
  });

  it("noto'g'ri kiritishda wizard davom etadi", async () => {
    const t = setup();
    await t.press("ch:add");
    await t.text("salom");
    expect(t.texts().at(-1)).toMatch(/Tanimadim/);
    expect(t.store.has(syncWizardKey(USER))).toBe(true);
  });
});
