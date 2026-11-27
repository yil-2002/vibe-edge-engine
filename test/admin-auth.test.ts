import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it } from "vitest";
import { AUTH_ERROR, AUTH_HINT, AUTH_PROMPT, registerAdminHandlers } from "../src/bot/admin";
import {
  ADMIN_LOCK_TTL_SEC,
  ADMIN_MAX_FAILS,
  adminAuthKey,
  adminAwaitKey,
  adminFailKey,
  attemptAdminAuth,
  isAdminAuthorized,
} from "../src/services/admin-auth";
import type { AppDeps } from "../src/types";

const PASSWORD = "s3cret-pass";
const USER = 42;

function makeKv() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number | undefined>();
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string, opts?: { expirationTtl?: number }) => {
      store.set(k, v);
      ttls.set(k, opts?.expirationTtl);
    },
    delete: async (k: string) => {
      store.delete(k);
      ttls.delete(k);
    },
  };
  return { kv: kv as unknown as KVNamespace, store, ttls };
}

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

function makeBot(password: string | undefined = PASSWORD, opts: { failKv?: boolean } = {}) {
  const { kv: baseKv, store, ttls } = makeKv();
  const kv = opts.failKv
    ? ({
        ...baseKv,
        get: async (k: string) => {
          if (k.startsWith("admin:fail:")) throw new Error("KV unavailable");
          return baseKv.get(k);
        },
      } as unknown as KVNamespace)
    : baseKv;
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const bot = new Bot("123:test", { botInfo });
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (method === "deleteMessage") throw new Error("Bad Request: message can't be deleted");
    return { ok: true, result: true } as never;
  });
  const deps = {
    env: { ALBUM_KV: kv, ADMIN_PASSWORD: password },
    db: {},
    waitUntil: () => undefined,
    origin: "https://w.example.dev",
  } as unknown as AppDeps;
  registerAdminHandlers(bot, deps);

  let updateId = 0;
  const send = async (text: string, chatType: "private" | "supergroup" = "private") => {
    calls.length = 0;
    const command = /^\/\w+/.exec(text)?.[0];
    const update: Update = {
      update_id: ++updateId,
      message: {
        message_id: 100 + updateId,
        date: 0,
        text,
        from: { id: USER, is_bot: false, first_name: "U" },
        chat: chatType === "private" ? { id: USER, type: "private", first_name: "U" } : { id: -100, type: "supergroup", title: "G" },
        ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
      },
    };
    await bot.handleUpdate(update);
    return {
      replies: calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text)),
      deleted: calls.some((c) => c.method === "deleteMessage" && c.payload.message_id === 100 + updateId),
    };
  };
  return { send, store, ttls };
}

describe("attemptAdminAuth", () => {
  it("to'g'ri parol sessiya ochadi va hisoblagichni tozalaydi", async () => {
    const { kv, store } = makeKv();
    store.set(adminFailKey(USER), "2");
    expect(await attemptAdminAuth(kv, USER, PASSWORD, PASSWORD)).toEqual({ status: "ok" });
    expect(store.get(adminAuthKey(USER))).toBe("1");
    expect(store.has(adminFailKey(USER))).toBe(false);
    expect(await isAdminAuthorized(kv, USER)).toBe(true);
  });

  it("bo'sh ADMIN_PASSWORD bilan hech qachon ruxsat yo'q", async () => {
    const { kv } = makeKv();
    expect((await attemptAdminAuth(kv, USER, "", "")).status).not.toBe("ok");
    expect((await attemptAdminAuth(kv, USER, "x", undefined)).status).not.toBe("ok");
    expect(await isAdminAuthorized(kv, USER)).toBe(false);
  });

  it("5 xatodan keyin TTL bilan blok, to'g'ri parol ham o'tmaydi", async () => {
    const { kv, store, ttls } = makeKv();
    for (let i = 1; i < ADMIN_MAX_FAILS; i++) {
      expect(await attemptAdminAuth(kv, USER, "bad", PASSWORD)).toEqual({ status: "wrong", remaining: ADMIN_MAX_FAILS - i });
    }
    expect(await attemptAdminAuth(kv, USER, "bad", PASSWORD)).toEqual({ status: "locked" });
    expect(store.get(adminFailKey(USER))).toBe(String(ADMIN_MAX_FAILS));
    expect(ttls.get(adminFailKey(USER))).toBe(ADMIN_LOCK_TTL_SEC);
    expect(await attemptAdminAuth(kv, USER, PASSWORD, PASSWORD)).toEqual({ status: "locked" });
    expect(await isAdminAuthorized(kv, USER)).toBe(false);

    // TTL tugashi (KV kalitni o'chiradi) — yana kirish mumkin.
    store.delete(adminFailKey(USER));
    expect(await attemptAdminAuth(kv, USER, PASSWORD, PASSWORD)).toEqual({ status: "ok" });
  });
});

describe("/auth, /logout, /start handlerlari", () => {
  it("avtorizatsiyasiz /start — kirish yo'riqnomasi", async () => {
    const { send } = makeBot();
    expect((await send("/start")).replies).toEqual([AUTH_HINT]);
    expect((await send("/routes")).replies).toEqual([AUTH_HINT]);
  });

  it("/auth to'g'ri parol: xabar o'chiriladi (xato e'tiborsiz), sessiya ochiladi", async () => {
    const { send, store } = makeBot();
    const res = await send(`/auth ${PASSWORD}`);
    expect(res.deleted).toBe(true);
    expect(res.replies).toEqual(["✅ Admin huquqi berildi. Endi /start yuborishingiz mumkin."]);
    expect(store.get(adminAuthKey(USER))).toBe("1");

    const logout = await send("/logout");
    expect(logout.replies).toEqual(["👋 Admin sessiyasi yopildi."]);
    expect(store.has(adminAuthKey(USER))).toBe(false);
    expect((await send("/start")).replies).toEqual([AUTH_HINT]);
  });

  it("/auth xato parol", async () => {
    const { send, store } = makeBot();
    const res = await send("/auth wrong");
    expect(res.deleted).toBe(true);
    expect(res.replies[0]).toMatch(/^❌ Parol noto'g'ri/);
    expect(store.get(adminFailKey(USER))).toBe("1");
    expect(store.has(adminAuthKey(USER))).toBe(false);
  });

  it("/auth 5 marta xatodan keyin bloklanadi", async () => {
    const { send, store } = makeBot();
    for (let i = 0; i < ADMIN_MAX_FAILS - 1; i++) await send("/auth nope");
    expect((await send("/auth nope")).replies[0]).toMatch(/^⛔ Juda ko'p/);
    const res = await send(`/auth ${PASSWORD}`);
    expect(res.replies[0]).toMatch(/^⛔ Juda ko'p/);
    expect(store.has(adminAuthKey(USER))).toBe(false);
  });

  it("guruhdagi /auth o'chiriladi va parol tekshirilmaydi", async () => {
    const { send, store } = makeBot();
    const res = await send(`/auth ${PASSWORD}`, "supergroup");
    expect(res.deleted).toBe(true);
    expect(store.has(adminAuthKey(USER))).toBe(false);
  });

  it("/auth parolsiz → parol so'raladi; keyingi oddiy xabar parol sifatida tekshiriladi", async () => {
    const { send, store, ttls } = makeBot();
    const ask = await send("/auth");
    expect(ask.replies).toEqual([AUTH_PROMPT]);
    expect(store.get(adminAwaitKey(USER))).toBe("1");
    expect(ttls.get(adminAwaitKey(USER))).toBeGreaterThan(0);

    const res = await send(PASSWORD);
    expect(res.deleted).toBe(true);
    expect(res.replies).toEqual(["✅ Admin huquqi berildi. Endi /start yuborishingiz mumkin."]);
    expect(store.get(adminAuthKey(USER))).toBe("1");
    expect(store.has(adminAwaitKey(USER))).toBe(false);
  });

  it("/auth parolsiz → xato parol ham javob oladi", async () => {
    const { send, store } = makeBot();
    await send("/auth");
    const res = await send("wrong");
    expect(res.deleted).toBe(true);
    expect(res.replies[0]).toMatch(/^❌ Parol noto'g'ri/);
    expect(store.has(adminAuthKey(USER))).toBe(false);
  });

  it("kutilmagan oddiy matn — jim qolmaydi, yo'riqnoma qaytadi va parol sifatida tekshirilmaydi", async () => {
    const { send, store } = makeBot();
    const res = await send(PASSWORD);
    expect(res.replies).toEqual([AUTH_HINT]);
    expect(store.has(adminAuthKey(USER))).toBe(false);
    expect(store.has(adminFailKey(USER))).toBe(false);
  });

  it("parol tekshiruvida ichki xato — foydalanuvchiga xato xabari qaytadi", async () => {
    const { send, store } = makeBot(PASSWORD, { failKv: true });
    const res = await send(`/auth ${PASSWORD}`);
    expect(res.replies).toEqual([AUTH_ERROR]);
    expect(store.has(adminAuthKey(USER))).toBe(false);
  });
});
