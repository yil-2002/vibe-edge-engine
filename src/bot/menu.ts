import { desc, eq } from "drizzle-orm";
import { InlineKeyboard, type Composer, type Context } from "grammy";
import { z } from "zod";
import { filters as filtersTable, routes as routesTable, type Filter } from "../db/schema";
import { escapeHtml } from "../lib/telegram";
import { invalidateRoutesCache } from "../services/forwarder";
import { logoutAdmin } from "../services/admin-auth";
import { formatR2Usage, getR2UsedBytes, R2_LIMIT_KEY } from "../services/storage";
import { clearSyncWizard, getSyncMap } from "../services/sync";
import { listVaultItems } from "../services/vault";
import type { AppDeps } from "../types";
import { formatRoute, parseAddFilter } from "./admin";
import { ensureWebhookUpdates } from "./webhook-heal";
import { reportError } from "../services/logger";
import { renderChannelsMenu, runGithubSync } from "./channels";

/* ------------------------------------------------------------------ */
/* Ekranlar (sof funksiyalar)                                           */
/* ------------------------------------------------------------------ */

export interface Screen {
  text: string;
  reply_markup: InlineKeyboard;
}

export const MAIN_MENU_TEXT = [
  "⚡️ <b>VibeEdge Engine</b> — boshqaruv paneli",
  "",
  "Bo'limni tanlang. Barcha slash buyruqlar ro'yxati: /help",
].join("\n");

export function renderMainMenu(): Screen {
  const kb = new InlineKeyboard()
    .text("🔗 Kanallar", "m:channels")
    .text("🔎 Filtrlar", "m:filters")
    .row()
    .text("▶️ Sinxronlash", "m:sync")
    .text("🗂 Vault", "m:vault")
    .row()
    .text("🛠 Build", "m:build")
    .text("🆔 Chat ID", "m:id")
    .row()
    .text("⚙️ Sozlamalar", "m:settings");
  return { text: MAIN_MENU_TEXT, reply_markup: kb };
}

const backKb = (to = "m:home"): InlineKeyboard => new InlineKeyboard().text("⬅️ Orqaga", to);

export function renderFiltersScreen(filters: Filter[]): Screen {
  const lines = ["🔎 <b>Filtrlar</b>", ""];
  const kb = new InlineKeyboard();
  if (filters.length === 0) lines.push("Hozircha filtr yo'q.");
  filters.forEach((f, i) => {
    const replacement = f.type === "replace" ? ` ⇒ «${escapeHtml(f.replacement ?? "")}»` : "";
    lines.push(`f#${f.id} (#${f.routeId}) ${f.type}: <code>${escapeHtml(f.pattern.slice(0, 80))}</code>${replacement}`);
    kb.text(`🗑 f#${f.id}`, `f:del:${f.id}`);
    if (i % 3 === 2) kb.row();
  });
  if (filters.length % 3 !== 0) kb.row();
  lines.push("", "Qo'shish — turini tanlang. O'chirish: 🗑 tugma yoki /del_filter &lt;id&gt;");
  kb.text("➕ Blacklist", "f:add:blacklist").text("➕ Whitelist", "f:add:whitelist").row();
  kb.text("➕ Replace", "f:add:replace").text("⬅️ Orqaga", "m:home");
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderIdScreen(userId: number, chatId: number): Screen {
  return {
    text: [
      "🆔 <b>Chat ID</b>",
      "",
      `Sizning ID: <code>${userId}</code>`,
      `Joriy chat ID: <code>${chatId}</code>`,
      "",
      "Kanal/guruh ID sini bilish uchun undan istalgan postni shu chatga forward qiling — bot ID sini qaytaradi.",
      "Guruh ichida: /id",
    ].join("\n"),
    reply_markup: backKb(),
  };
}

export function renderSettingsScreen(usedBytes: number, limitReached: boolean): Screen {
  return {
    text: [
      "⚙️ <b>Sozlamalar</b>",
      "",
      `📦 R2 xotira: <b>${formatR2Usage(usedBytes)}</b>`,
      limitReached ? "🛑 Limitga yetildi — yangi fayllar yozilmayapti" : "✅ Yozish faol",
    ].join("\n"),
    reply_markup: new InlineKeyboard().text("🚪 Chiqish (/logout)", "m:logout").row().text("⬅️ Orqaga", "m:home"),
  };
}

/* ------------------------------------------------------------------ */
/* Filtr qo'shish wizard'i (KV)                                         */
/* ------------------------------------------------------------------ */

const FILTER_WIZARD_TTL_SEC = 600;
export const filterWizardKey = (chatId: number): string => `menu:filter:${chatId}`;
const filterTypeSchema = z.enum(["blacklist", "whitelist", "replace"]);
const filterWizardSchema = z.object({ type: filterTypeSchema, routeId: z.number().int().positive() });
type FilterWizard = z.infer<typeof filterWizardSchema>;

async function getFilterWizard(kv: KVNamespace, chatId: number): Promise<FilterWizard | null> {
  const raw = await kv.get(filterWizardKey(chatId));
  if (!raw) return null;
  try {
    const parsed = filterWizardSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const PATTERN_HINT: Record<Filter["type"], string> = {
  blacklist: "Shu so'z/ifoda bor postlar o'tkazilmaydi.",
  whitelist: "Faqat shu so'z/ifoda bor postlar o'tkaziladi.",
  replace: "Format: <code>pattern =&gt; almashtirish</code> (almashtirish bo'sh bo'lishi mumkin).",
};

/* ------------------------------------------------------------------ */
/* Handlerlar                                                           */
/* ------------------------------------------------------------------ */

/** Callback bo'lsa joriy xabarni tahrirlaydi, aks holda yangi xabar yuboradi. */
async function show(ctx: Context, screen: Screen): Promise<void> {
  const opts = { parse_mode: "HTML" as const, reply_markup: screen.reply_markup, link_preview_options: { is_disabled: true } };
  if (ctx.callbackQuery?.message) {
    try {
      await ctx.editMessageText(screen.text, opts);
      return;
    } catch {
      // "message is not modified" yoki eski xabar — yangisini yuboramiz
    }
  }
  await ctx.reply(screen.text, opts);
}

/** `admin` — faqat avtorizatsiyadan o'tgan private chat composer i. */
export function registerMenuHandlers<C extends Context>(admin: Composer<C>, deps: AppDeps): void {
  const kv = deps.env.ALBUM_KV;

  const loadFilters = (): Promise<Filter[]> => deps.db.select().from(filtersTable).orderBy(desc(filtersTable.id)).limit(60);

  const screens: Record<string, (ctx: Context) => Promise<Screen>> = {
    home: async () => renderMainMenu(),
    channels: async () => {
      const menu = renderChannelsMenu(await getSyncMap(kv));
      return { text: menu.text, reply_markup: menu.reply_markup };
    },
    routes: async () => {
      const allRoutes = await deps.db.select().from(routesTable).orderBy(desc(routesTable.id)).limit(30);
      const allFilters = allRoutes.length > 0 ? await loadFilters() : [];
      const body =
        allRoutes.length === 0
          ? "Marshrutlar yo'q. Qo'shish: /add_route &lt;source&gt; &lt;target&gt; [copy|forward] [nolinks]"
          : allRoutes.map((r) => formatRoute(r, allFilters.filter((f) => f.routeId === r.id))).join("\n\n");
      const text = `🧭 <b>Marshrutlar</b> (forwarder)\n\n${body}\n\n/toggle_route &lt;id&gt; · /del_route &lt;id&gt;`;
      return { text: text.slice(0, 4000), reply_markup: backKb("m:channels") };
    },
    filters: async () => renderFiltersScreen(await loadFilters()),
    sync: async () => ({ text: `▶️ <b>Sinxronlash</b>\n\n${escapeHtml(await runGithubSync(deps))}`, reply_markup: backKb() }),
    vault: async () => {
      const items = await listVaultItems(deps, 10);
      const lines = ["🗂 <b>Vault</b> — oxirgi elementlar", ""];
      if (items.length === 0) lines.push("Vault bo'sh.");
      for (const i of items) {
        const tags = i.tags ? ` <i>#${escapeHtml(i.tags.replace(/,/g, " #"))}</i>` : "";
        lines.push(`<b>#${i.id}</b> ${escapeHtml(i.title)}${i.r2ImageKey ? " 🖼" : ""}${tags}`);
      }
      lines.push(
        "",
        "<b>Saqlash:</b> istalgan xabar/rasmga <i>reply</i> qilib <code>/vault [sarlavha | izoh #teg]</code> yuboring.",
        "O'chirish: /del_vault &lt;id&gt; · Qidiruv: /find &lt;so'rov&gt;",
      );
      return { text: lines.join("\n").slice(0, 4000), reply_markup: backKb() };
    },
    build: async () => {
      const items = await listVaultItems(deps, 10);
      const kb = new InlineKeyboard();
      for (const i of items) kb.text(`📦 #${i.id} ${i.title.slice(0, 40)}`, `build:${i.id}`).row();
      kb.text("⬅️ Orqaga", "m:home");
      const text =
        items.length === 0
          ? "🛠 <b>Build</b>\n\nVault bo'sh — avval 🗂 Vault orqali element saqlang."
          : "🛠 <b>Build</b>\n\nREADY_TO_BUILD.md yaratish uchun vault elementini tanlang (yoki /build &lt;id&gt;):";
      return { text, reply_markup: kb };
    },
    id: async (ctx) => renderIdScreen(ctx.from?.id ?? 0, ctx.chat?.id ?? 0),
    settings: async () => {
      const [used, flag] = await Promise.all([getR2UsedBytes(deps.env), kv.get(R2_LIMIT_KEY)]);
      return renderSettingsScreen(used, flag === "1");
    },
  };

  const resetWizards = async (chatId: number): Promise<void> => {
    await Promise.all([kv.delete(filterWizardKey(chatId)), clearSyncWizard(kv, chatId)]);
  };

  admin.command("start", async (ctx) => {
    // Inline tugmalar ishlashi uchun webhook callback_query ni qabul qilishi shart.
    deps.waitUntil(
      ensureWebhookUpdates(ctx.api, deps.env.WEBHOOK_SECRET).catch((error) =>
        reportError(deps.env, error, { where: "menu.webhook_heal" }),
      ),
    );
    if (ctx.chat) await resetWizards(ctx.chat.id);
    await show(ctx, renderMainMenu());
  });

  admin.callbackQuery(/^m:([a-z]+)$/, async (ctx) => {
    const name = ctx.match[1] ?? "";
    const chatId = ctx.chat?.id;
    if (name === "logout") {
      if (ctx.from) await logoutAdmin(kv, ctx.from.id);
      await ctx.answerCallbackQuery({ text: "👋 Chiqildi" });
      await ctx.editMessageText("👋 Admin sessiyasi yopildi. Qayta kirish: /auth").catch(() => ctx.reply("👋 Admin sessiyasi yopildi."));
      return;
    }
    const render = screens[name];
    if (!render) return ctx.answerCallbackQuery();
    if (name === "sync") await ctx.answerCallbackQuery({ text: "⏳ GitHub ga yuborilmoqda…" });
    else await ctx.answerCallbackQuery();
    if (name === "home" && chatId !== undefined) await resetWizards(chatId);
    await show(ctx, await render(ctx));
  });

  admin.callbackQuery(/^f:(add|rt|del):([a-z]+|\d{1,12})(?::(\d{1,12}))?$/, async (ctx) => {
    const [, action, arg, extra] = ctx.match;
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return ctx.answerCallbackQuery();

    if (action === "del") {
      const id = Number(arg);
      const deleted = await deps.db.delete(filtersTable).where(eq(filtersTable.id, id)).returning({ id: filtersTable.id });
      invalidateRoutesCache();
      await ctx.answerCallbackQuery({ text: deleted.length > 0 ? `🗑 f#${id} o'chirildi` : `❌ f#${id} topilmadi` });
      await show(ctx, renderFiltersScreen(await loadFilters()));
      return;
    }

    const type = filterTypeSchema.safeParse(arg);
    if (!type.success) return ctx.answerCallbackQuery();

    if (action === "add") {
      await ctx.answerCallbackQuery();
      const allRoutes = await deps.db.select().from(routesTable).orderBy(desc(routesTable.id)).limit(20);
      if (allRoutes.length === 0) {
        await show(ctx, {
          text: "❌ Avval marshrut yarating: /add_route &lt;source&gt; &lt;target&gt;",
          reply_markup: backKb("m:filters"),
        });
        return;
      }
      const kb = new InlineKeyboard();
      for (const r of allRoutes) kb.text(`#${r.id} ${r.sourceChatId} → ${r.targetChatId}`.slice(0, 60), `f:rt:${type.data}:${r.id}`).row();
      kb.text("⬅️ Orqaga", "m:filters");
      await show(ctx, { text: `➕ <b>${type.data}</b> — qaysi marshrutga?`, reply_markup: kb });
      return;
    }

    // action === "rt"
    const routeId = Number(extra);
    if (!Number.isSafeInteger(routeId) || routeId <= 0) return ctx.answerCallbackQuery();
    await kv.put(filterWizardKey(chatId), JSON.stringify({ type: type.data, routeId }), { expirationTtl: FILTER_WIZARD_TTL_SEC });
    await ctx.answerCallbackQuery();
    await show(ctx, {
      text: `✍️ #${routeId} uchun <b>${type.data}</b> pattern ni yuboring.\n${PATTERN_HINT[type.data]}\nRegex uchun: <code>/ifoda/flags</code>`,
      reply_markup: new InlineKeyboard().text("❌ Bekor qilish", "m:filters"),
    });
  });

  // Filtr wizard'i faol bo'lsa — buyruq bo'lmagan matn pattern sifatida olinadi.
  admin.on("message:text", async (ctx, next) => {
    if (ctx.message.text.startsWith("/")) return next();
    const wizard = await getFilterWizard(kv, ctx.chat.id);
    if (!wizard) return next();
    const parsed = parseAddFilter(`${wizard.routeId} ${wizard.type} ${ctx.message.text}`);
    if (!parsed.ok) {
      await ctx.reply(`❌ ${parsed.error}\nQayta yuboring yoki /start.`);
      return;
    }
    const [route] = await deps.db.select({ id: routesTable.id }).from(routesTable).where(eq(routesTable.id, wizard.routeId)).limit(1);
    await kv.delete(filterWizardKey(ctx.chat.id));
    if (!route) {
      await ctx.reply(`❌ Marshrut #${wizard.routeId} topilmadi`);
      return;
    }
    const [created] = await deps.db.insert(filtersTable).values(parsed.value).returning();
    if (!created) throw new Error("filters insert hech narsa qaytarmadi");
    invalidateRoutesCache();
    await ctx.reply(`✅ f#${created.id} (${created.type}) #${created.routeId} ga qo'shildi`);
    await show(ctx, renderFiltersScreen(await loadFilters()));
  });
}
