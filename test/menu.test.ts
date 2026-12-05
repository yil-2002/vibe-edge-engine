import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { Bot, type Api } from "grammy";
import type { Update } from "grammy/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAdminHandlers } from "../src/bot/admin";
import { formatDispatchError } from "../src/bot/channels";
import { awaitKey, draftKey, getDraft, renderMainMenu } from "../src/bot/menu";
import { ensureWebhookUpdates, resetWebhookHealCache } from "../src/bot/webhook-heal";
import * as schema from "../src/db/schema";
import { adminAuthKey } from "../src/services/admin-auth";
import { getSyncMap, SYNC_MAP_KEY } from "../src/services/sync";
import type { AppDeps } from "../src/types";

const USER = 42;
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

type Btn = { text: string; callback_data: string };

afterEach(() => vi.restoreAllMocks());

/** Haqiqiy migratsiya bilan in-memory SQLite (drizzle sqlite-proxy). */
function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const ddl = ["0000_init", "0001_sync_status"]
    .map((name) => readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url).pathname, "utf8"))
    .join("--> statement-breakpoint");
  for (const stmt of ddl.split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
  const db = drizzle(
    async (sql, params, method) => {
      const st = sqlite.prepare(sql);
      if (method === "run") {
        st.run(...(params as never[]));
        return { rows: [] };
      }
      st.setReturnArrays(true);
      const rows = st.all(...(params as never[])) as unknown as unknown[][];
      return { rows: method === "get" ? (rows[0] as unknown as unknown[][]) : rows };
    },
    { schema },
  );
  return { db, sqlite };
}

function setup(envExtra: Record<string, unknown> = {}) {
  const store = new Map<string, string>([[adminAuthKey(USER), "1"]]);
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
  } as unknown as KVNamespace;
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  const bot = new Bot("123:test", { botInfo });
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (method === "getChat") {
      const p = payload as { chat_id: string };
      if (p.chat_id === "@yoqkanal") return { ok: false, error_code: 400, description: "Bad Request: chat not found" } as never;
      return { ok: true, result: { id: -1005555, type: "channel", title: "Kanal 5" } } as never;
    }
    return { ok: true, result: true } as never;
  });
  const { db, sqlite } = makeDb();
  const deps = {
    env: { ALBUM_KV: kv, WEBHOOK_SECRET: "wh", ...envExtra },
    db,
    waitUntil: (p: Promise<unknown>) => void p.catch(() => undefined),
    origin: "https://w.example.dev",
  } as unknown as AppDeps;
  registerAdminHandlers(bot, deps);
  let id = 1;
  const send = (text: string, extra: Record<string, unknown> = {}) =>
    bot.handleUpdate({
      update_id: id++,
      message: {
        message_id: id,
        date: 0,
        text,
        from,
        chat,
        ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {}),
        ...extra,
      },
    } as Update);
  const press = (data: string) =>
    bot.handleUpdate({
      update_id: id++,
      callback_query: {
        id: `cb${id}`,
        from,
        chat_instance: "x",
        data,
        message: { message_id: 99, date: 0, chat, text: "menu", from: { id: 1, is_bot: true, first_name: "bot" } },
      },
    } as Update);
  const last = (method?: string) => calls.filter((c) => !method || c.method === method).at(-1)!;
  const lastText = () => String(calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").at(-1)?.payload.text);
  const alerts = () => calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.payload.text ?? ""));
  return { store, kv, calls, send, press, last, lastText, alerts, sqlite };
}

const keyboardOf = (payload: Record<string, unknown>): Btn[][] =>
  ((payload.reply_markup as { inline_keyboard: Btn[][] }) ?? { inline_keyboard: [] }).inline_keyboard;

describe("asosiy menyu", () => {
  it("2 ustunli grid va draft holati", () => {
    const empty = renderMainMenu({ filters: [] });
    expect(empty.reply_markup.inline_keyboard.map((r) => r.map((b) => b.text))).toEqual([
      ["📥 Manba", "🎯 Manzil"],
      ["🔎 Filtr", "▶️ Boshlash"],
      ["📊 Juftliklar", "⚙️ Sozlamalar"],
    ]);
    expect(empty.text).toContain("🏠 <b>Asosiy menyu</b>");
    expect(empty.text).toContain("Manba → Manzil → Filtr → Boshlash");
    expect(empty.text).toContain("📥 Manba: <i>tanlanmagan</i>");
    expect(empty.text).toContain("🔎 Filtr: yo'q");
    const full = renderMainMenu({ sourceId: -1001, sourceLabel: "A<b>", targetId: -1002, filters: [{ type: "blacklist", pattern: "x", replacement: null }] });
    expect(full.text).toContain("📥 Manba: <code>-1001</code> — A&lt;b&gt;");
    expect(full.text).toContain("🎯 Manzil: <code>-1002</code>");
    expect(full.text).toContain("🔎 Filtr: 1 ta");
  });

  it("/start menyuni yuboradi", async () => {
    const t = setup();
    await t.send("/start");
    const msg = t.last("sendMessage");
    expect(keyboardOf(msg.payload)[0]?.[0]?.callback_data).toBe("m:source");
    expect(String(msg.payload.text)).toContain("tanlanmagan");
  });
});

describe("Manba → Manzil → Filtr → Boshlash", () => {
  it("ID va forward orqali tanlab, menyuga qaytadi", async () => {
    const t = setup();
    await t.press("m:source");
    expect(t.store.get(awaitKey(USER))).toBe("source");
    expect(keyboardOf(t.last("editMessageText").payload).flat().map((b) => b.callback_data)).toEqual(["m:home"]);
    await t.send("https://t.me/c/1234567890/55");
    expect(t.lastText()).toContain("✅ Manba saqlandi");
    expect(t.lastText()).toContain("📥 Manba: <code>-1001234567890</code>");
    expect(t.store.has(awaitKey(USER))).toBe(false);

    await t.press("m:target");
    await t.send("", { text: "post", forward_origin: { type: "channel", chat: { id: -1009, type: "channel", title: "Manzil K" }, message_id: 3, date: 0 } });
    expect(t.lastText()).toContain("🎯 Manzil: <code>-1009</code> — Manzil K");
    expect(await getDraft(t.kv, USER)).toMatchObject({ sourceId: -1001234567890, targetId: -1009, targetLabel: "Manzil K" });
  });

  it("@kanal getChat orqali; topilmasa xato va kutish davom etadi", async () => {
    const t = setup();
    await t.press("m:source");
    await t.send("@yoqkanal");
    expect(t.lastText()).toMatch(/topilmadi/);
    expect(t.store.get(awaitKey(USER))).toBe("source");
    await t.send("@bor_kanal");
    expect((await getDraft(t.kv, USER)).sourceId).toBe(-1005555);
    expect((await getDraft(t.kv, USER)).sourceLabel).toBe("Kanal 5");
  });

  it("noto'g'ri kiritish va Manba = Manzil rad etiladi", async () => {
    const t = setup();
    await t.press("m:source");
    await t.send("salom");
    expect(t.lastText()).toMatch(/Tanimadim/);
    await t.send("-1001");
    await t.press("m:target");
    await t.send("-1001");
    expect(t.lastText()).toMatch(/bir xil/);
    expect((await getDraft(t.kv, USER)).targetId).toBeUndefined();
  });

  it("filtr qo'shish (blacklist/replace), yaroqsiz regex, 🗑 o'chirish", async () => {
    const t = setup();
    await t.press("m:filter");
    expect(keyboardOf(t.last("editMessageText").payload).flat().map((b) => b.callback_data)).toEqual([
      "d:fadd:blacklist",
      "d:fadd:whitelist",
      "d:fadd:replace",
      "m:home",
    ]);
    await t.press("d:fadd:blacklist");
    await t.send("reklama");
    await t.press("d:fadd:replace");
    await t.send("/(/ => x");
    expect(t.lastText()).toMatch(/Pattern yaroqsiz/);
    expect(t.store.get(awaitKey(USER))).toBe("filter:replace");
    await t.send("eski => yangi");
    const draft = await getDraft(t.kv, USER);
    expect(draft.filters).toEqual([
      { type: "blacklist", pattern: "reklama", replacement: null },
      { type: "replace", pattern: "eski", replacement: "yangi" },
    ]);
    expect(keyboardOf(t.last("sendMessage").payload)[0]?.map((b) => b.callback_data)).toEqual(["d:fdel:0", "d:fdel:1"]);
    await t.press("d:fdel:0");
    expect((await getDraft(t.kv, USER)).filters).toEqual([{ type: "replace", pattern: "eski", replacement: "yangi" }]);
  });

  it("regex filtr qabul qilinadi; haqiqiy buyruq kutishni bekor qiladi", async () => {
    const t = setup();
    await t.press("d:fadd:whitelist");
    await t.send("/reklama/i");
    expect((await getDraft(t.kv, USER)).filters).toEqual([{ type: "whitelist", pattern: "/reklama/i", replacement: null }]);
    await t.press("m:source");
    await t.send("/help");
    expect(t.store.has(awaitKey(USER))).toBe(false);
  });

  it("Boshlash: Manba/Manzil yo'q bo'lsa ogohlantiradi", async () => {
    const t = setup();
    await t.press("m:begin");
    expect(t.alerts().at(-1)).toMatch(/Manba va 🎯 Manzil/);
    expect(await getSyncMap(t.kv)).toEqual([]);
  });

  it("Boshlash: juftlik + marshrut + filtrlar saqlanadi, draft tozalanadi, dispatch ketadi", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const t = setup({ GITHUB_PAT: "p", GITHUB_REPO: "u/anim-studio" });
    t.store.set(
      draftKey(USER),
      JSON.stringify({ sourceId: -1001, sourceLabel: "Src", targetId: -1002, filters: [{ type: "blacklist", pattern: "ad", replacement: null }] }),
    );
    await t.press("m:begin");
    expect(await getSyncMap(t.kv)).toEqual([{ source: -1001, target: -1002, label: "Src" }]);
    expect(t.sqlite.prepare("select source_chat_id s, target_chat_id t, mode from routes").all()).toEqual([
      { s: "-1001", t: "-1002", mode: "copy" },
    ]);
    expect(t.sqlite.prepare("select type, pattern from filters").all()).toEqual([{ type: "blacklist", pattern: "ad" }]);
    expect(t.store.has(draftKey(USER))).toBe(false);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(t.lastText()).toContain("✅ <b>Boshlandi!</b>");
    expect(t.lastText()).toContain("ishga tushirildi");

    // Takroriy Boshlash — marshrut va bir xil filtr ikkilanmaydi, nofaol marshrut yoqiladi
    t.sqlite.exec("update routes set is_active = 0");
    t.store.set(
      draftKey(USER),
      JSON.stringify({ sourceId: -1001, targetId: -1002, filters: [{ type: "blacklist", pattern: "ad", replacement: null }] }),
    );
    await t.press("m:begin");
    expect(t.sqlite.prepare("select count(*) n, max(is_active) a from routes").get()).toEqual({ n: 1, a: 1 });
    expect(t.sqlite.prepare("select count(*) n from filters").get()).toEqual({ n: 1 });
    expect(await getSyncMap(t.kv)).toHaveLength(1);
  });

  it("Boshlash: dispatch xatosi bo'lsa ham saqlanadi va sababi ko'rsatiladi", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ message: "nope" }), { status: 403 }));
    const t = setup({ GITHUB_PAT: "p", GITHUB_REPO: "u/r" });
    t.store.set(draftKey(USER), JSON.stringify({ sourceId: -1001, targetId: -1002, filters: [] }));
    await t.press("m:begin");
    expect(t.lastText()).toContain("Boshlandi");
    expect(t.lastText()).toContain("HTTP 403");
    expect(await getSyncMap(t.kv)).toHaveLength(1);
  });
});

describe("Juftliklar va Sozlamalar", () => {
  it("Juftliklar: ro'yxat, 🗑 juftlik va mos marshrutni o'chiradi", async () => {
    const t = setup();
    t.store.set(SYNC_MAP_KEY, JSON.stringify([{ source: -1001, target: -1002 }]));
    t.sqlite.exec("insert into routes (source_chat_id, target_chat_id) values ('-1001','-1002')");
    t.sqlite.exec("insert into filters (route_id, type, pattern) values (1,'blacklist','x')");
    await t.press("m:pairs");
    const datas = keyboardOf(t.last("editMessageText").payload).flat().map((b) => b.callback_data);
    expect(datas).toEqual(["ch:del:-1001:-1002", "ch:sync", "m:home"]);
    await t.press("ch:del:-1001:-1002");
    expect(await getSyncMap(t.kv)).toEqual([]);
    expect(t.sqlite.prepare("select count(*) n from routes").get()).toEqual({ n: 0 });
    expect(t.sqlite.prepare("select count(*) n from filters").get()).toEqual({ n: 0 });
  });

  it("Juftlik o'chirilganda /add_route bilan sozlangan marshrut qoladi", async () => {
    const t = setup();
    t.store.set(SYNC_MAP_KEY, JSON.stringify([{ source: -1001, target: -1002 }]));
    t.sqlite.exec("insert into routes (source_chat_id, target_chat_id, mode) values ('-1001','-1002','forward')");
    await t.press("ch:del:-1001:-1002");
    expect(await getSyncMap(t.kv)).toEqual([]);
    expect(t.sqlite.prepare("select count(*) n from routes").get()).toEqual({ n: 1 });
  });

  it("Sozlamalar: Vault, Build, Chat ID, Chiqish, Orqaga", async () => {
    const t = setup();
    await t.press("m:settings");
    const edit = t.last("editMessageText");
    expect(String(edit.payload.text)).toContain("R2 xotira");
    expect(keyboardOf(edit.payload).flat().map((b) => b.callback_data)).toEqual(["m:vault", "m:build", "m:id", "m:logout", "m:home"]);
    await t.press("m:id");
    expect(t.lastText()).toContain(`<code>${USER}</code>`);
    expect(keyboardOf(t.last("editMessageText").payload).flat().at(-1)?.callback_data).toBe("m:settings");
  });

  it("Chiqish tugmasi sessiyani yopadi", async () => {
    const t = setup();
    await t.press("m:logout");
    expect(t.store.has(adminAuthKey(USER))).toBe(false);
  });

  it("Orqaga kutish holatini bekor qiladi", async () => {
    const t = setup();
    await t.press("m:source");
    await t.press("m:home");
    expect(t.store.has(awaitKey(USER))).toBe(false);
  });
});

describe("formatDispatchError", () => {
  it("403/404/401 uchun tushuntirish", () => {
    expect(formatDispatchError({ ok: false, reason: "http_error", status: 403, acceptedPermissions: "contents=write" })).toMatch(
      /Contents: Read and write.*contents=write/s,
    );
    expect(formatDispatchError({ ok: false, reason: "http_error", status: 404, repo: "a/b" })).toMatch(/GITHUB_REPO/);
    expect(formatDispatchError({ ok: false, reason: "http_error", status: 401 })).toMatch(/yaroqsiz/);
  });
});

describe("ensureWebhookUpdates", () => {
  const mkApi = (allowed: string[] | undefined, url = "https://w.dev/webhook") => {
    const setWebhook = vi.fn(async () => true);
    const api = { getWebhookInfo: vi.fn(async () => ({ url, allowed_updates: allowed })), setWebhook };
    return { api: api as unknown as Api, setWebhook };
  };

  it("callback_query yo'q bo'lsa qayta o'rnatadi (URL va secret saqlanadi)", async () => {
    resetWebhookHealCache();
    const { api, setWebhook } = mkApi(["message", "channel_post"]);
    expect(await ensureWebhookUpdates(api, "sec")).toBe("fixed");
    const [url, opts] = setWebhook.mock.calls[0] as unknown as [string, { secret_token: string; allowed_updates: string[] }];
    expect(url).toBe("https://w.dev/webhook");
    expect(opts.secret_token).toBe("sec");
    expect(opts.allowed_updates).toEqual(expect.arrayContaining(["callback_query", "message", "edited_channel_post"]));
  });

  it("bo'sh ro'yxat (standart) — tegmaydi; webhook yo'q — tegmaydi", async () => {
    resetWebhookHealCache();
    const a = mkApi([]);
    expect(await ensureWebhookUpdates(a.api, "sec")).toBe("ok");
    expect(a.setWebhook).not.toHaveBeenCalled();
    resetWebhookHealCache();
    const b = mkApi(undefined, "");
    expect(await ensureWebhookUpdates(b.api, "sec")).toBe("no_webhook");
    expect(b.setWebhook).not.toHaveBeenCalled();
  });
});
