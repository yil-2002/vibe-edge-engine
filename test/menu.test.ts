import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAdminHandlers } from "../src/bot/admin";
import { formatDispatchError } from "../src/bot/channels";
import { filterWizardKey, renderMainMenu } from "../src/bot/menu";
import { adminAuthKey } from "../src/services/admin-auth";
import { ensureWebhookUpdates, resetWebhookHealCache } from "../src/bot/webhook-heal";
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
    return { ok: true, result: true } as never;
  });
  const deps = {
    env: { ALBUM_KV: kv, ...envExtra },
    db: {},
    waitUntil: () => undefined,
    origin: "https://w.example.dev",
  } as unknown as AppDeps;
  registerAdminHandlers(bot, deps);
  let id = 1;
  const command = (text: string) =>
    bot.handleUpdate({
      update_id: id++,
      message: { message_id: id, date: 0, text, from, chat, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] },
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
  return { store, calls, command, press };
}

const keyboardOf = (payload: Record<string, unknown>): Btn[][] =>
  ((payload.reply_markup as { inline_keyboard: Btn[][] }) ?? { inline_keyboard: [] }).inline_keyboard;

describe("asosiy menyu", () => {
  it("2 ustunli grid, oxirgi qator to'liq kenglikda", () => {
    const rows = renderMainMenu().reply_markup.inline_keyboard.map((r) => r.map((b) => b.text));
    expect(rows).toEqual([
      ["🔗 Kanallar", "🔎 Filtrlar"],
      ["▶️ Sinxronlash", "🗂 Vault"],
      ["🛠 Build", "🆔 Chat ID"],
      ["⚙️ Sozlamalar"],
    ]);
  });

  it("/start menyuni yuboradi, /help eski ro'yxatni", async () => {
    const { calls, command } = setup();
    await command("/start");
    const start = calls.find((c) => c.method === "sendMessage")!;
    expect(keyboardOf(start.payload)[0]?.[0]?.callback_data).toBe("m:channels");
    expect(String(start.payload.text)).not.toMatch(/add_route/);
  });

  it("Chat ID va Sozlamalar ekranlari Orqaga tugmasi bilan tahrirlanadi", async () => {
    const { calls, press } = setup();
    await press("m:id");
    const edit = calls.find((c) => c.method === "editMessageText")!;
    expect(String(edit.payload.text)).toContain(`<code>${USER}</code>`);
    expect(keyboardOf(edit.payload).flat().at(-1)?.callback_data).toBe("m:home");

    await press("m:settings");
    const settings = calls.filter((c) => c.method === "editMessageText").at(-1)!;
    expect(keyboardOf(settings.payload).flat().map((b) => b.callback_data)).toEqual(["m:logout", "m:home"]);
  });

  it("Chiqish tugmasi sessiyani yopadi", async () => {
    const { store, press } = setup();
    await press("m:logout");
    expect(store.has(adminAuthKey(USER))).toBe(false);
  });

  it("Kanallar ekranida Marshrutlar va Orqaga bor", async () => {
    const { calls, press } = setup();
    await press("m:channels");
    const datas = keyboardOf(calls.find((c) => c.method === "editMessageText")!.payload).flat().map((b) => b.callback_data);
    expect(datas).toEqual(expect.arrayContaining(["ch:add", "ch:sync", "m:routes", "m:home"]));
  });

  it("Sinxronlash 403 — sababi bilan", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), {
        status: 403,
        headers: { "x-accepted-github-permissions": "contents=write" },
      }),
    );
    const { calls, press } = setup({ GITHUB_PAT: "p", GITHUB_REPO: "u/anim-studio" });
    await press("m:sync");
    const text = String(calls.find((c) => c.method === "editMessageText")!.payload.text);
    expect(text).toContain("HTTP 403 (u/anim-studio)");
    expect(text).toContain("Contents: Read and write");
    expect(text).toContain("contents=write");
  });

  it("/start filtr wizard'ini tozalaydi", async () => {
    const { store, command } = setup();
    store.set(filterWizardKey(USER), JSON.stringify({ type: "blacklist", routeId: 1 }));
    await command("/start");
    expect(store.has(filterWizardKey(USER))).toBe(false);
  });
});

describe("formatDispatchError", () => {
  it("404 va 401 uchun tushuntirish", () => {
    expect(formatDispatchError({ ok: false, reason: "http_error", status: 404, repo: "a/b" })).toMatch(/GITHUB_REPO/);
    expect(formatDispatchError({ ok: false, reason: "http_error", status: 401 })).toMatch(/yaroqsiz/);
  });
});

describe("ensureWebhookUpdates", () => {
  const mkApi = (allowed: string[] | undefined, url = "https://w.dev/webhook") => {
    const setWebhook = vi.fn(async () => true);
    const api = { getWebhookInfo: vi.fn(async () => ({ url, allowed_updates: allowed })), setWebhook };
    return { api: api as unknown as import("grammy").Api, setWebhook };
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

  it("bo'sh ro'yxat (standart) yoki to'liq — tegmaydi", async () => {
    resetWebhookHealCache();
    const { api, setWebhook } = mkApi([]);
    expect(await ensureWebhookUpdates(api, "sec")).toBe("ok");
    expect(setWebhook).not.toHaveBeenCalled();
  });

  it("webhook yo'q — tegmaydi", async () => {
    resetWebhookHealCache();
    const { api, setWebhook } = mkApi(undefined, "");
    expect(await ensureWebhookUpdates(api, "sec")).toBe("no_webhook");
    expect(setWebhook).not.toHaveBeenCalled();
  });
});
