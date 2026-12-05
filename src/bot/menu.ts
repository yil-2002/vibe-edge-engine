import { and, eq } from "drizzle-orm";
import { InlineKeyboard, type Composer, type Context } from "grammy";
import type { Message } from "grammy/types";
import { z } from "zod";
import { filters as filtersTable, routes as routesTable } from "../db/schema";
import { escapeHtml } from "../lib/telegram";
import { logoutAdmin } from "../services/admin-auth";
import { invalidateRoutesCache } from "../services/forwarder";
import { reportError } from "../services/logger";
import { formatR2Usage, getR2UsedBytes, R2_LIMIT_KEY } from "../services/storage";
import { addSyncPair, getSyncMap, MAX_SYNC_PAIRS, parseChatRef } from "../services/sync";
import { listVaultItems } from "../services/vault";
import type { AppDeps } from "../types";
import { parseAddFilter } from "./admin";
import { renderChannelsMenu, runGithubSync, SYNC_STARTED_TEXT } from "./channels";
import { followSync } from "./status";
import { ensureWebhookUpdates } from "./webhook-heal";

/* ------------------------------------------------------------------ */
/* Draft: Manba → Manzil → Filtr → Boshlash (har admin uchun KV da)     */
/* ------------------------------------------------------------------ */

const DRAFT_TTL_SEC = 7 * 24 * 3600;
const AWAIT_TTL_SEC = 600;
export const MAX_DRAFT_FILTERS = 20;

export const draftKey = (userId: number): string => `menu:draft:${userId}`;
export const awaitKey = (chatId: number): string => `menu:await:${chatId}`;

const chatIdSchema = z.number().int().refine((n) => n !== 0 && Number.isSafeInteger(n));
const filterType = z.enum(["blacklist", "whitelist", "replace"]);
const draftFilter = z.object({ type: filterType, pattern: z.string().min(1).max(500), replacement: z.string().max(500).nullable() });
const draftSchema = z.object({
  sourceId: chatIdSchema.optional(),
  sourceLabel: z.string().max(128).optional(),
  targetId: chatIdSchema.optional(),
  targetLabel: z.string().max(128).optional(),
  filters: z.array(draftFilter).max(MAX_DRAFT_FILTERS).default([]),
});
export type Draft = z.infer<typeof draftSchema>;
export type DraftFilter = z.infer<typeof draftFilter>;

const awaitSchema = z.enum(["source", "target", "filter:blacklist", "filter:whitelist", "filter:replace"]);
type AwaitState = z.infer<typeof awaitSchema>;

export async function getDraft(kv: KVNamespace, userId: number): Promise<Draft> {
  const raw = await kv.get(draftKey(userId));
  if (raw) {
    try {
      const parsed = draftSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // buzilgan qiymat — bo'sh draft
    }
  }
  return { filters: [] };
}

async function saveDraft(kv: KVNamespace, userId: number, draft: Draft): Promise<void> {
  await kv.put(draftKey(userId), JSON.stringify(draft), { expirationTtl: DRAFT_TTL_SEC });
}

/* ------------------------------------------------------------------ */
/* Ekranlar (sof funksiyalar)                                           */
/* ------------------------------------------------------------------ */

export interface Screen {
  text: string;
  reply_markup: InlineKeyboard;
}

const backKb = (to = "m:home"): InlineKeyboard => new InlineKeyboard().text("⬅️ Orqaga", to);

function formatChat(id: number | undefined, label: string | undefined): string {
  if (id === undefined) return "<i>tanlanmagan</i>";
  return `<code>${id}</code>${label ? ` — ${escapeHtml(label)}` : ""}`;
}

export function renderMainMenu(draft: Draft, notice?: string): Screen {
  const text = [
    ...(notice ? [notice, ""] : []),
    "🏠 <b>Asosiy menyu</b>",
    "Manba → Manzil → Filtr → Boshlash",
    "",
    `📥 Manba: ${formatChat(draft.sourceId, draft.sourceLabel)}`,
    `🎯 Manzil: ${formatChat(draft.targetId, draft.targetLabel)}`,
    `🔎 Filtr: ${draft.filters.length > 0 ? `${draft.filters.length} ta` : "yo'q"}`,
  ].join("\n");
  const kb = new InlineKeyboard()
    .text("📥 Manba", "m:source")
    .text("🎯 Manzil", "m:target")
    .row()
    .text("🔎 Filtr", "m:filter")
    .text("▶️ Boshlash", "m:begin")
    .row()
    .text("📊 Juftliklar", "m:pairs")
    .text("⚙️ Sozlamalar", "m:settings");
  return { text, reply_markup: kb };
}

const CHAT_PROMPT: Record<"source" | "target", string> = {
  source: "📥 <b>Manba</b> — postlar qayerdan olinsin?",
  target: "🎯 <b>Manzil</b> — postlar qayerga yuborilsin?",
};

export function renderChatPrompt(kind: "source" | "target"): Screen {
  return {
    text: [
      CHAT_PROMPT[kind],
      "",
      "Quyidagilardan birini yuboring:",
      "• kanal ID si: <code>-1001234567890</code>",
      "• username: <code>@kanal</code>",
      "• post linki: <code>https://t.me/c/…/…</code>",
      "• yoki o'sha kanaldan bitta postni forward qiling",
    ].join("\n"),
    reply_markup: backKb(),
  };
}

const FILTER_LABEL: Record<DraftFilter["type"], string> = {
  blacklist: "⛔ Blacklist",
  whitelist: "✅ Whitelist",
  replace: "✏️ Replace",
};

export function renderFilterScreen(draft: Draft): Screen {
  const lines = ["🔎 <b>Filtr</b>", ""];
  const kb = new InlineKeyboard();
  if (draft.filters.length === 0) lines.push("Hozircha filtr yo'q (hamma postlar o'tadi).");
  draft.filters.forEach((f, i) => {
    const replacement = f.type === "replace" ? ` ⇒ «${escapeHtml(f.replacement ?? "")}»` : "";
    lines.push(`${i + 1}. ${FILTER_LABEL[f.type]}: <code>${escapeHtml(f.pattern.slice(0, 80))}</code>${replacement}`);
    kb.text(`🗑 ${i + 1}`, `d:fdel:${i}`);
    if (i % 4 === 3) kb.row();
  });
  if (draft.filters.length % 4 !== 0) kb.row();
  lines.push(
    "",
    "⛔ Blacklist — shu so'z bor postlar o'tmaydi",
    "✅ Whitelist — faqat shu so'z bor postlar o'tadi",
    "✏️ Replace — matnni almashtiradi",
  );
  kb.text("➕ Blacklist", "d:fadd:blacklist").text("➕ Whitelist", "d:fadd:whitelist").row();
  kb.text("➕ Replace", "d:fadd:replace").text("⬅️ Orqaga", "m:home");
  return { text: lines.join("\n"), reply_markup: kb };
}

const PATTERN_HINT: Record<DraftFilter["type"], string> = {
  blacklist: "So'z yoki ifodani yuboring — u bor postlar o'tkazilmaydi.",
  whitelist: "So'z yoki ifodani yuboring — faqat u bor postlar o'tkaziladi.",
  replace: "Format: <code>nima =&gt; nimaga</code> (o'ng tomon bo'sh bo'lsa — o'chiriladi).",
};

export function renderSettingsScreen(usedBytes: number, limitReached: boolean): Screen {
  return {
    text: [
      "⚙️ <b>Sozlamalar</b>",
      "",
      `📦 R2 xotira: <b>${formatR2Usage(usedBytes)}</b>`,
      limitReached ? "🛑 Limitga yetildi — yangi fayllar yozilmayapti" : "✅ Yozish faol",
    ].join("\n"),
    reply_markup: new InlineKeyboard()
      .text("🗂 Vault", "m:vault")
      .text("🛠 Build", "m:build")
      .row()
      .text("🆔 Chat ID", "m:id")
      .text("🚪 Chiqish (/logout)", "m:logout")
      .row()
      .text("⬅️ Orqaga", "m:home"),
  };
}

export function renderIdScreen(userId: number, chat: number): Screen {
  return {
    text: [
      "🆔 <b>Chat ID</b>",
      "",
      `Sizning ID: <code>${userId}</code>`,
      `Joriy chat ID: <code>${chat}</code>`,
      "",
      "Kanal/guruh ID sini bilish uchun undan istalgan postni shu chatga forward qiling — bot ID sini qaytaradi.",
      "Guruh ichida: /id",
    ].join("\n"),
    reply_markup: backKb("m:settings"),
  };
}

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

/** Telegram buyrug'i: `/nom`, ixtiyoriy `@bot`, keyin bo'shliq yoki matn oxiri. */
export const COMMAND_RE = /^\/[A-Za-z0-9_]{1,32}(?:@[A-Za-z0-9_]+)?(?:\s|$)/;

type ChatPick = { ok: true; id: number; title?: string } | { ok: false; error: string };

/** Forward, `-100…` ID, t.me/c link yoki `@kanal` → chat ID (+ nom). */
async function resolveChat(ctx: Context, message: Message): Promise<ChatPick> {
  const origin = message.forward_origin;
  if (origin?.type === "channel") return { ok: true, id: origin.chat.id, title: origin.chat.title };
  if (origin?.type === "chat") return { ok: true, id: origin.sender_chat.id, title: origin.sender_chat.title };
  const text = message.text?.trim() ?? "";
  const id = text ? parseChatRef(text) : null;
  if (id !== null) return { ok: true, id };
  if (/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(text)) {
    try {
      const chat = await ctx.api.getChat(text);
      return { ok: true, id: chat.id, ...("title" in chat && chat.title ? { title: chat.title } : {}) };
    } catch {
      return { ok: false, error: `❌ ${escapeHtml(text)} topilmadi yoki bot uni ko'ra olmaydi. ID yuboring yoki postni forward qiling.` };
    }
  }
  return { ok: false, error: "❌ Tanimadim. <code>-100…</code> ID, <code>@kanal</code>, post linki yoki forward yuboring." };
}

/** `admin` — faqat avtorizatsiyadan o'tgan private chat composer i. */
export function registerMenuHandlers<C extends Context>(admin: Composer<C>, deps: AppDeps): void {
  const kv = deps.env.ALBUM_KV;

  const setAwait = (chat: number, state: AwaitState) => kv.put(awaitKey(chat), state, { expirationTtl: AWAIT_TTL_SEC });
  const clearAwait = (chat: number) => kv.delete(awaitKey(chat));
  const getAwait = async (chat: number): Promise<AwaitState | null> => {
    const parsed = awaitSchema.safeParse(await kv.get(awaitKey(chat)));
    return parsed.success ? parsed.data : null;
  };

  const home = async (ctx: Context, userId: number, notice?: string) => show(ctx, renderMainMenu(await getDraft(kv, userId), notice));

  /** ▶️ Boshlash: juftlik + marshrut + filtrlarni saqlaydi, draft ni tozalaydi, tg_sync ni ishga tushiradi. */
  const begin = async (ctx: Context, userId: number): Promise<void> => {
    const draft = await getDraft(kv, userId);
    const source = draft.sourceId;
    const target = draft.targetId;
    if (source === undefined || target === undefined) {
      const missing = [source === undefined ? "📥 Manba" : null, target === undefined ? "🎯 Manzil" : null].filter(Boolean);
      await ctx.answerCallbackQuery({ text: `⚠️ Avval tanlang: ${missing.join(" va ")}`, show_alert: true });
      return;
    }
    // Ikki marta bosilsa ikkinchisi bo'sh draft ko'radi (marshrut ikkilanmaydi).
    await kv.delete(draftKey(userId));
    await ctx.answerCallbackQuery({ text: "⏳ Saqlanmoqda…" });

    const pairs = await getSyncMap(kv);
    const pairExists = pairs.some((p) => p.source === source && p.target === target);
    if (!pairExists && pairs.length >= MAX_SYNC_PAIRS) {
      await saveDraft(kv, userId, draft);
      await home(ctx, userId, "⚠️ Juftliklar soni chegarasiga yetildi. 📊 Juftliklar dan keraksizini o'chiring.");
      return;
    }

    try {
      // Avval D1 (marshrut + filtrlar), keyin KV juftligi — D1 xatosida yarim holat qolmasin.
      const [existing] = await deps.db
        .select({ id: routesTable.id, isActive: routesTable.isActive })
        .from(routesTable)
        .where(and(eq(routesTable.sourceChatId, String(source)), eq(routesTable.targetChatId, String(target))))
        .limit(1);
      let routeId: number;
      if (existing) {
        routeId = existing.id;
        if (!existing.isActive) await deps.db.update(routesTable).set({ isActive: true }).where(eq(routesTable.id, routeId));
      } else {
        const [created] = await deps.db
          .insert(routesTable)
          .values({ sourceChatId: String(source), targetChatId: String(target), mode: "copy", removeLinks: false, customFooter: null })
          .returning({ id: routesTable.id });
        if (!created) throw new Error("routes insert hech narsa qaytarmadi");
        routeId = created.id;
      }
      if (draft.filters.length > 0) {
        const current = await deps.db.select().from(filtersTable).where(eq(filtersTable.routeId, routeId));
        const sig = (f: { type: string; pattern: string; replacement: string | null }) => `${f.type}\u0000${f.pattern}\u0000${f.replacement ?? ""}`;
        const have = new Set(current.map(sig));
        const fresh = draft.filters.filter((f) => !have.has(sig(f)));
        if (fresh.length > 0) {
          await deps.db
            .insert(filtersTable)
            .values(fresh.map((f) => ({ routeId, type: f.type, pattern: f.pattern, replacement: f.replacement })));
        }
      }
      if (!pairExists) {
        const pair = await addSyncPair(kv, { source, target, ...(draft.sourceLabel ? { label: draft.sourceLabel } : {}) });
        if (!pair.ok && pair.reason !== "duplicate") throw new Error(`addSyncPair: ${pair.reason}`);
      }
    } catch (error) {
      invalidateRoutesCache();
      await saveDraft(kv, userId, draft);
      deps.waitUntil(reportError(deps.env, error, { where: "menu.begin" }));
      await home(ctx, userId, "❌ Saqlashda xato. Draft saqlab qolindi, qayta urinib ko'ring. Xato logga yuborildi.");
      return;
    }
    invalidateRoutesCache();

    const syncText = await runGithubSync(deps);
    if (syncText === SYNC_STARTED_TEXT) await followSync(ctx, deps); // jonli holat xabari
    const lines = [
      "✅ <b>Boshlandi!</b>",
      "",
      `📥 ${formatChat(source, draft.sourceLabel)}`,
      `🎯 ${formatChat(target, draft.targetLabel)}`,
      `🔎 Filtr: ${draft.filters.length > 0 ? `${draft.filters.length} ta` : "yo'q"}`,
      "",
      syncText === SYNC_STARTED_TEXT ? "🔄 Sinxronlash (GitHub tg_sync) ishga tushirildi." : `⚠️ Sinxronlash: ${escapeHtml(syncText)}`,
    ];
    await show(ctx, {
      text: lines.join("\n"),
      reply_markup: new InlineKeyboard().text("📊 Juftliklar", "m:pairs").text("🏠 Asosiy menyu", "m:home"),
    });
  };

  const screens: Record<string, (ctx: Context, userId: number) => Promise<Screen>> = {
    home: async (_ctx, userId) => renderMainMenu(await getDraft(kv, userId)),
    filter: async (_ctx, userId) => renderFilterScreen(await getDraft(kv, userId)),
    pairs: async () => renderChannelsMenu(await getSyncMap(kv)),
    settings: async () => {
      const [used, flag] = await Promise.all([getR2UsedBytes(deps.env), kv.get(R2_LIMIT_KEY)]);
      return renderSettingsScreen(used, flag === "1");
    },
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
      return { text: lines.join("\n").slice(0, 4000), reply_markup: backKb("m:settings") };
    },
    build: async () => {
      const items = await listVaultItems(deps, 10);
      const kb = new InlineKeyboard();
      for (const i of items) kb.text(`📦 #${i.id} ${i.title.slice(0, 40)}`, `build:${i.id}`).row();
      kb.text("⬅️ Orqaga", "m:settings");
      const text =
        items.length === 0
          ? "🛠 <b>Build</b>\n\nVault bo'sh — avval 🗂 Vault orqali element saqlang."
          : "🛠 <b>Build</b>\n\nREADY_TO_BUILD.md yaratish uchun vault elementini tanlang (yoki /build &lt;id&gt;):";
      return { text, reply_markup: kb };
    },
    id: async (ctx, userId) => renderIdScreen(userId, ctx.chat?.id ?? 0),
  };

  admin.command("start", async (ctx) => {
    // Inline tugmalar ishlashi uchun webhook callback_query ni qabul qilishi shart.
    deps.waitUntil(
      ensureWebhookUpdates(ctx.api, deps.env.WEBHOOK_SECRET).catch((error) =>
        reportError(deps.env, error, { where: "menu.webhook_heal" }),
      ),
    );
    await clearAwait(ctx.chat.id);
    await home(ctx, ctx.from?.id ?? ctx.chat.id);
  });

  admin.callbackQuery(/^m:([a-z]+)$/, async (ctx) => {
    const name = ctx.match[1] ?? "";
    const chat = ctx.chat?.id;
    const userId = ctx.from.id;
    if (chat === undefined) return ctx.answerCallbackQuery();
    await clearAwait(chat);

    if (name === "logout") {
      await logoutAdmin(kv, userId);
      await ctx.answerCallbackQuery({ text: "👋 Chiqildi" });
      await ctx.editMessageText("👋 Admin sessiyasi yopildi. Qayta kirish: /auth").catch(() => ctx.reply("👋 Admin sessiyasi yopildi."));
      return;
    }
    if (name === "begin") return begin(ctx, userId);
    if (name === "source" || name === "target") {
      await setAwait(chat, name);
      await ctx.answerCallbackQuery();
      await show(ctx, renderChatPrompt(name));
      return;
    }
    const render = screens[name];
    if (!render) return ctx.answerCallbackQuery();
    await ctx.answerCallbackQuery();
    await show(ctx, await render(ctx, userId));
  });

  admin.callbackQuery(/^d:(fadd|fdel):([a-z]+|\d{1,2})$/, async (ctx) => {
    const [, action, arg] = ctx.match;
    const chat = ctx.chat?.id;
    const userId = ctx.from.id;
    if (chat === undefined) return ctx.answerCallbackQuery();
    const draft = await getDraft(kv, userId);

    if (action === "fdel") {
      const index = Number(arg);
      if (index < draft.filters.length) {
        draft.filters.splice(index, 1);
        await saveDraft(kv, userId, draft);
      }
      await ctx.answerCallbackQuery({ text: "🗑 O'chirildi" });
      await show(ctx, renderFilterScreen(draft));
      return;
    }

    const type = filterType.safeParse(arg);
    if (!type.success) return ctx.answerCallbackQuery();
    if (draft.filters.length >= MAX_DRAFT_FILTERS) {
      await ctx.answerCallbackQuery({ text: `⚠️ Ko'pi bilan ${MAX_DRAFT_FILTERS} ta filtr`, show_alert: true });
      return;
    }
    await setAwait(chat, `filter:${type.data}`);
    await ctx.answerCallbackQuery();
    await show(ctx, {
      text: `${FILTER_LABEL[type.data]}\n\n${PATTERN_HINT[type.data]}\nRegex uchun: <code>/ifoda/flags</code>`,
      reply_markup: backKb("m:filter"),
    });
  });

  // Manba/Manzil/Filtr kutilayotgan bo'lsa — buyruq bo'lmagan xabar shu yerda ushlanadi.
  admin.on("message", async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return next();
    // "/ifoda/i" kabi regex filtr matni; haqiqiy buyruqlar admin.ts da kutishni bekor qiladi.
    if (ctx.message.text !== undefined && COMMAND_RE.test(ctx.message.text)) return next();
    const state = await getAwait(ctx.chat.id);
    if (!state) return next();
    const draft = await getDraft(kv, userId);

    if (state === "source" || state === "target") {
      const pick = await resolveChat(ctx, ctx.message);
      if (!pick.ok) {
        await ctx.reply(pick.error, { parse_mode: "HTML" });
        return;
      }
      const other = state === "source" ? draft.targetId : draft.sourceId;
      if (other === pick.id) {
        await ctx.reply("⚠️ Manba va Manzil bir xil bo'lishi mumkin emas. Boshqasini yuboring.");
        return;
      }
      const label = pick.title?.slice(0, 128);
      if (state === "source") {
        draft.sourceId = pick.id;
        draft.sourceLabel = label;
      } else {
        draft.targetId = pick.id;
        draft.targetLabel = label;
      }
      await saveDraft(kv, userId, draft);
      await clearAwait(ctx.chat.id);
      await show(ctx, renderMainMenu(draft, state === "source" ? "✅ Manba saqlandi" : "✅ Manzil saqlandi"));
      return;
    }

    // filter:<type>
    const text = ctx.message.text;
    if (!text) {
      await ctx.reply("✍️ Filtr uchun matn yuboring.");
      return;
    }
    const type = filterType.parse(state.slice("filter:".length));
    const parsed = parseAddFilter(`1 ${type} ${text}`);
    if (!parsed.ok) {
      await ctx.reply(`❌ ${parsed.error}\nQayta yuboring yoki ⬅️ Orqaga.`);
      return;
    }
    draft.filters.push({ type, pattern: parsed.value.pattern, replacement: parsed.value.replacement });
    await saveDraft(kv, userId, draft);
    await clearAwait(ctx.chat.id);
    await show(ctx, renderFilterScreen(draft));
  });
}
