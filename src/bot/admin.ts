import { desc, eq, inArray } from "drizzle-orm";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { Message } from "grammy/types";
import { filters as filtersTable, routes as routesTable, type Filter, type Route } from "../db/schema";
import { publishToQstash } from "../lib/qstash";
import { escapeHtml } from "../lib/telegram";
import { compilePattern, invalidateRoutesCache } from "../services/forwarder";
import {
  ADMIN_AWAIT_TTL_SEC,
  adminAwaitKey,
  attemptAdminAuth,
  isAdminAuthorized,
  logoutAdmin,
  type AuthAttempt,
} from "../services/admin-auth";
import { reportError } from "../services/logger";
import { registerChannelHandlers, SYNC_STARTED_TEXT } from "./channels";
import { awaitKey, COMMAND_RE, registerMenuHandlers } from "./menu";
import { registerStatusHandlers } from "./status";
import { formatR2Usage, getR2UsedBytes, R2_LIMIT_KEY } from "../services/storage";
import {
  deleteVaultItem,
  deriveTitle,
  extractFirstUrl,
  getVaultItem,
  listVaultItems,
  parseVaultArgs,
  saveToVault,
  searchVault,
  type VaultImage,
} from "../services/vault";
import { searchRadar } from "../mcp/server";
import type { AppDeps, BuildJobPayload } from "../types";

/* ------------------------------------------------------------------ */
/* Buyruq argumentlarini tahlil qilish (sof funksiyalar)                */
/* ------------------------------------------------------------------ */

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const SOURCE_CHAT_ID = /^-?\d{1,20}$/;
const TARGET_CHAT_ID = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

export interface AddRouteArgs {
  sourceChatId: string;
  targetChatId: string;
  mode: "copy" | "forward";
  removeLinks: boolean;
  customFooter: string | null;
}

export const ADD_ROUTE_USAGE =
  "/add_route <source_chat_id> <target_chat_id> [copy|forward] [nolinks] [| footer matni]";

export function parseAddRoute(raw: string): ParseResult<AddRouteArgs> {
  const pipe = raw.indexOf("|");
  const head = (pipe >= 0 ? raw.slice(0, pipe) : raw).trim();
  const footer = pipe >= 0 ? raw.slice(pipe + 1).trim() : "";
  const tokens = head.split(/\s+/).filter(Boolean);

  const [source, target, ...flags] = tokens;
  if (!source || !target) return { ok: false, error: `Format: ${ADD_ROUTE_USAGE}` };
  if (!SOURCE_CHAT_ID.test(source)) return { ok: false, error: "source_chat_id raqamli ID bo'lishi kerak (masalan -1001234567890)" };
  if (!TARGET_CHAT_ID.test(target)) return { ok: false, error: "target_chat_id raqamli ID yoki @username bo'lishi kerak" };
  if (source === target) return { ok: false, error: "Manba va manzil bir xil bo'lishi mumkin emas" };

  let mode: AddRouteArgs["mode"] = "copy";
  let removeLinks = false;
  for (const flag of flags) {
    const lower = flag.toLowerCase();
    if (lower === "copy" || lower === "forward") mode = lower;
    else if (lower === "nolinks") removeLinks = true;
    else return { ok: false, error: `Noma'lum parametr: ${flag}. Format: ${ADD_ROUTE_USAGE}` };
  }
  if (footer.length > 500) return { ok: false, error: "Footer 500 belgidan oshmasin" };

  return { ok: true, value: { sourceChatId: source, targetChatId: target, mode, removeLinks, customFooter: footer || null } };
}

export interface AddFilterArgs {
  routeId: number;
  type: Filter["type"];
  pattern: string;
  replacement: string | null;
}

export const ADD_FILTER_USAGE =
  "/add_filter <route_id> <blacklist|whitelist|replace> <pattern> [=> almashtirish]\nRegex uchun: /ifoda/flags";

export function parseAddFilter(raw: string): ParseResult<AddFilterArgs> {
  const match = /^\s*(\d+)\s+(blacklist|whitelist|replace)\s+([\s\S]+)$/i.exec(raw);
  if (!match) return { ok: false, error: `Format: ${ADD_FILTER_USAGE}` };
  const routeId = Number(match[1]);
  const type = (match[2] ?? "").toLowerCase() as Filter["type"];
  let rest = (match[3] ?? "").trim();
  let replacement: string | null = null;

  if (type === "replace") {
    const arrow = rest.indexOf("=>");
    if (arrow < 0) return { ok: false, error: "replace uchun: <pattern> => <almashtirish> (bo'sh bo'lishi mumkin)" };
    replacement = rest.slice(arrow + 2).trim();
    rest = rest.slice(0, arrow).trim();
  }
  if (!rest) return { ok: false, error: "Pattern bo'sh" };

  try {
    compilePattern(rest);
  } catch (error) {
    return { ok: false, error: `Pattern yaroqsiz: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, value: { routeId, type, pattern: rest, replacement } };
}

export function parsePositiveId(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,12}$/.test(trimmed)) return null;
  const id = Number(trimmed);
  return id > 0 ? id : null;
}

/** Uzun javobni Telegram limitiga mos bo'laklarga qator bo'yicha ajratadi. */
export function chunkText(text: string, limit = 4000): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const piece = line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
    if (current.length + piece.length + 1 > limit) {
      chunks.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n${piece}` : piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Forward qilingan xabarning asl chat ID si (kanal/guruh ID sini bilish uchun). */
export function forwardOriginId(message: Message | undefined): { id: number; title: string } | null {
  const origin = message?.forward_origin;
  if (!origin) return null;
  switch (origin.type) {
    case "channel":
      return { id: origin.chat.id, title: origin.chat.title ?? "kanal" };
    case "chat":
      return { id: origin.sender_chat.id, title: origin.sender_chat.title ?? "chat" };
    case "user":
      return { id: origin.sender_user.id, title: origin.sender_user.first_name };
    default:
      return null;
  }
}

export function formatRoute(route: Route, routeFilters: Filter[]): string {
  const status = route.isActive ? "✅" : "⏸";
  const parts = [
    `${status} <b>#${route.id}</b> <code>${escapeHtml(route.sourceChatId)}</code> → <code>${escapeHtml(route.targetChatId)}</code> [${route.mode}]`,
  ];
  const opts: string[] = [];
  if (route.removeLinks) opts.push("nolinks");
  if (route.customFooter) opts.push(`footer: «${escapeHtml(route.customFooter.slice(0, 60))}»`);
  if (opts.length > 0) parts.push(`   ${opts.join(" · ")}`);
  for (const f of routeFilters) {
    const replacement = f.type === "replace" ? ` ⇒ «${escapeHtml(f.replacement ?? "")}»` : "";
    parts.push(`   • f#${f.id} ${f.type}: <code>${escapeHtml(f.pattern)}</code>${replacement}`);
  }
  return parts.join("\n");
}

/** Telegram Bot API orqali yuklab olish chegarasi. */
const MAX_VAULT_IMAGE_BYTES = 20 * 1024 * 1024;

/** Vault uchun rasm faylini aniqlash: eng katta `photo` yoki rasm turidagi `document`. */
export function pickImageFile(message: Message): { fileId: string; size: number | undefined; contentType: string } | null {
  const photo = message.photo?.at(-1);
  if (photo) return { fileId: photo.file_id, size: photo.file_size, contentType: "image/jpeg" };
  const doc = message.document;
  if (doc?.mime_type?.startsWith("image/")) return { fileId: doc.file_id, size: doc.file_size, contentType: doc.mime_type };
  return null;
}

async function downloadImage(ctx: Context, token: string, message: Message): Promise<VaultImage | null> {
  const file = pickImageFile(message);
  if (!file) return null;
  if (file.size !== undefined && file.size > MAX_VAULT_IMAGE_BYTES) {
    throw new Error(`Rasm juda katta (${file.size} bayt, limit 20MB)`);
  }
  const meta = await ctx.api.getFile(file.fileId);
  if (!meta.file_path) throw new Error("Telegram file_path qaytarmadi");
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${meta.file_path}`);
  if (!response.ok) throw new Error(`Rasmni yuklab bo'lmadi: HTTP ${response.status}`);
  return { bytes: await response.arrayBuffer(), contentType: file.contentType };
}

/* ------------------------------------------------------------------ */
/* Handlerlar                                                           */
/* ------------------------------------------------------------------ */

export const HELP_TEXT = [
  "<b>VibeEdge Engine</b> — admin panel",
  "/start — asosiy menyu (Manba → Manzil → Filtr → Boshlash)",
  "",
  `<code>${escapeHtml(ADD_ROUTE_USAGE)}</code>`,
  "/routes — yo'nalishlar va filtrlar",
  "/toggle_route &lt;id&gt; — yoqish/o'chirish",
  "/del_route &lt;id&gt; — yo'nalishni o'chirish",
  `<code>${escapeHtml(ADD_FILTER_USAGE)}</code>`,
  "/del_filter &lt;id&gt; — filtrni o'chirish",
  "/id — chat ID (kanal ID si uchun undan postni shu yerga forward qiling)",
  "/vault [sarlavha | izoh #teg] — xabarga reply qilib saqlash; argumentsiz — oxirgi elementlar",
  "/build &lt;id&gt; — vault elementidan READY_TO_BUILD.md",
  "/find &lt;so'rov&gt; — vault va radar bo'yicha semantik qidiruv",
  "/del_vault &lt;id&gt; — vault elementini (rasm, vektor, kesh bilan) o'chirish",
  "/channels — juftliklar ro'yxati (o'chirish, hozir sinxronlash)",
  "/sync — kanal sinxronizatorini (GitHub Actions) ishga tushirish",
  "/status — sinxronizatsiya holati (jonli xabar)",
  "/logout — admin sessiyasini yopish",
].join("\n");

async function replyChunks(ctx: Context, text: string): Promise<void> {
  for (const chunk of chunkText(text)) {
    await ctx.reply(chunk, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  }
}

export { SYNC_STARTED_TEXT };

export const AUTH_HINT = "🔒 Kirish uchun: /auth <parol>";
export const AUTH_PROMPT = "🔑 Parolni keyingi xabarda yuboring (5 daqiqa ichida). Xabar darhol o'chiriladi.";
export const AUTH_FORBIDDEN = "⛔ Bu akkauntga admin huquqi berilmagan.";
export const AUTH_ERROR = "⚠️ Parolni tekshirishda ichki xato. Birozdan keyin qayta urinib ko'ring.";

/** Parol yozilgan xabarni darhol o'chirishga harakat qiladi (xato bo'lsa e'tiborsiz). */
async function deleteSilently(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  const messageId = ctx.message?.message_id;
  if (chatId === undefined || messageId === undefined) return;
  try {
    await ctx.api.deleteMessage(chatId, messageId);
  } catch {
    // ruxsat yo'q yoki allaqachon o'chirilgan — muhim emas
  }
}

export function registerAdminHandlers(bot: Bot, deps: AppDeps): void {
  const kv = deps.env.ALBUM_KV;
  const isAdminCtx = (ctx: Context): Promise<boolean> => isAdminAuthorized(kv, ctx.from?.id, deps.env.ADMIN_USER_IDS);

  // Guruhda /auth — parol forwarder orqali kanallarga ketmasin: o'chiramiz va to'xtatamiz.
  bot.chatType(["group", "supergroup"]).command("auth", async (ctx) => {
    await deleteSilently(ctx);
    await ctx.reply("⚠️ /auth faqat bot bilan shaxsiy chatda ishlaydi. Parolni almashtirishni tavsiya qilaman.");
  });

  // Guruhlarda faqat /id; admin bo'lmasa — oddiy xabar sifatida forwarderga o'tadi.
  bot.chatType(["group", "supergroup"]).command("id", async (ctx, next) => {
    if (!(await isAdminCtx(ctx))) return next();
    await ctx.reply(`Chat ID: <code>${ctx.chat.id}</code>`, { parse_mode: "HTML" });
  });

  const priv = bot.chatType("private");

  /** Parolni tekshirib, har qanday natijada (shu jumladan ichki xatoda) javob qaytaradi. */
  const checkPassword = async (ctx: Context, userId: number, password: string): Promise<void> => {
    let result: AuthAttempt;
    try {
      result = await attemptAdminAuth(kv, userId, password, deps.env.ADMIN_PASSWORD, deps.env.ADMIN_USER_IDS);
    } catch (error) {
      deps.waitUntil(reportError(deps.env, error, { where: "admin.auth" }));
      await ctx.reply(AUTH_ERROR);
      return;
    }
    if (result.status === "ok") {
      await ctx.reply("✅ Admin huquqi berildi. Endi /start yuborishingiz mumkin.");
    } else if (result.status === "forbidden") {
      await ctx.reply(AUTH_FORBIDDEN);
    } else if (result.status === "wrong") {
      await ctx.reply(`❌ Parol noto'g'ri (qolgan urinishlar: ${result.remaining})`);
    } else {
      await ctx.reply("⛔ Juda ko'p xato urinish. 15 daqiqadan keyin qayta urinib ko'ring.");
    }
  };

  // /auth va /logout — admin tekshiruvidan oldin.
  priv.command("auth", async (ctx) => {
    await deleteSilently(ctx);
    const password = ctx.match.trim();
    if (!password) {
      // Ko'p foydalanuvchi "/auth" ni bosib, parolni alohida xabarda yuboradi — shuni kutamiz.
      await kv.put(adminAwaitKey(ctx.from.id), "1", { expirationTtl: ADMIN_AWAIT_TTL_SEC });
      await ctx.reply(AUTH_PROMPT);
      return;
    }
    await kv.delete(adminAwaitKey(ctx.from.id));
    await checkPassword(ctx, ctx.from.id, password);
  });

  priv.command("logout", async (ctx) => {
    await logoutAdmin(kv, ctx.from.id);
    await ctx.reply("👋 Admin sessiyasi yopildi.");
  });

  const admin = priv;

  // Avtorizatsiyasiz foydalanuvchi hech qachon jim qoldirilmaydi.
  admin.use(async (ctx, next) => {
    if (await isAdminCtx(ctx)) return next();
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "🔒 /auth kerak" });
      return;
    }
    if (!ctx.message || !ctx.from) return;
    const text = ctx.message.text;
    if (text !== undefined && !text.startsWith("/") && (await kv.get(adminAwaitKey(ctx.from.id))) === "1") {
      await kv.delete(adminAwaitKey(ctx.from.id));
      await deleteSilently(ctx);
      await checkPassword(ctx, ctx.from.id, text.trim());
      return;
    }
    await ctx.reply(AUTH_HINT);
  });

  // Har qanday buyruq menyudagi Manba/Manzil/Filtr kutish holatini bekor qiladi.
  admin.use(async (ctx, next) => {
    const text = ctx.message?.text;
    if (text !== undefined && ctx.chat && COMMAND_RE.test(text)) await kv.delete(awaitKey(ctx.chat.id));
    return next();
  });

  admin.command("help", async (ctx) => {
    const [used, limitFlag] = await Promise.all([getR2UsedBytes(deps.env), deps.env.ALBUM_KV.get(R2_LIMIT_KEY)]);
    const stats = `\n\n📦 R2: <b>${formatR2Usage(used)}</b>${limitFlag === "1" ? " — 🛑 yozish to'xtatilgan" : ""}`;
    await ctx.reply(HELP_TEXT + stats, { parse_mode: "HTML" });
  });

  admin.command("id", async (ctx) => {
    const origin = forwardOriginId(ctx.message?.reply_to_message);
    const lines = [`Sizning ID: <code>${ctx.from.id}</code>`, `Chat ID: <code>${ctx.chat.id}</code>`];
    if (origin) lines.push(`Asl manba: ${escapeHtml(origin.title)} — <code>${origin.id}</code>`);
    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  });

  admin.command("add_route", async (ctx) => {
    const parsed = parseAddRoute(ctx.match);
    if (!parsed.ok) {
      await ctx.reply(`❌ ${parsed.error}`);
      return;
    }
    const args = parsed.value;
    try {
      await ctx.api.getChat(args.targetChatId);
    } catch (error) {
      await ctx.reply(
        `❌ Bot manzil chatni ko'ra olmayapti (${args.targetChatId}). Botni u yerda administrator qiling.\n${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    const [created] = await deps.db
      .insert(routesTable)
      .values({
        sourceChatId: args.sourceChatId,
        targetChatId: args.targetChatId,
        mode: args.mode,
        removeLinks: args.removeLinks,
        customFooter: args.customFooter,
      })
      .returning();
    if (!created) throw new Error("routes insert hech narsa qaytarmadi");
    invalidateRoutesCache();
    await ctx.reply(`✅ Yo'nalish yaratildi:\n${formatRoute(created, [])}`, { parse_mode: "HTML" });
  });

  admin.command("routes", async (ctx) => {
    const allRoutes = await deps.db.select().from(routesTable).orderBy(desc(routesTable.id)).limit(100);
    if (allRoutes.length === 0) {
      await ctx.reply(`Yo'nalishlar yo'q. Qo'shish: ${ADD_ROUTE_USAGE}`);
      return;
    }
    const allFilters = await deps.db
      .select()
      .from(filtersTable)
      .where(
        inArray(
          filtersTable.routeId,
          allRoutes.map((r) => r.id),
        ),
      );
    const text = allRoutes.map((r) => formatRoute(r, allFilters.filter((f) => f.routeId === r.id))).join("\n\n");
    await replyChunks(ctx, text);
  });

  admin.command("toggle_route", async (ctx) => {
    const id = parsePositiveId(ctx.match);
    if (id === null) {
      await ctx.reply("Format: /toggle_route <id>");
      return;
    }
    const [existing] = await deps.db.select().from(routesTable).where(eq(routesTable.id, id)).limit(1);
    if (!existing) {
      await ctx.reply(`❌ #${id} topilmadi`);
      return;
    }
    await deps.db.update(routesTable).set({ isActive: !existing.isActive }).where(eq(routesTable.id, id));
    invalidateRoutesCache();
    await ctx.reply(`#${id} ${existing.isActive ? "⏸ o'chirildi" : "✅ yoqildi"}`);
  });

  admin.command("del_route", async (ctx) => {
    const id = parsePositiveId(ctx.match);
    if (id === null) {
      await ctx.reply("Format: /del_route <id>");
      return;
    }
    await deps.db.delete(filtersTable).where(eq(filtersTable.routeId, id));
    const deleted = await deps.db.delete(routesTable).where(eq(routesTable.id, id)).returning({ id: routesTable.id });
    invalidateRoutesCache();
    await ctx.reply(deleted.length > 0 ? `🗑 #${id} va uning filtrlari o'chirildi` : `❌ #${id} topilmadi`);
  });

  admin.command("add_filter", async (ctx) => {
    const parsed = parseAddFilter(ctx.match);
    if (!parsed.ok) {
      await ctx.reply(`❌ ${parsed.error}`);
      return;
    }
    const args = parsed.value;
    const [route] = await deps.db.select({ id: routesTable.id }).from(routesTable).where(eq(routesTable.id, args.routeId)).limit(1);
    if (!route) {
      await ctx.reply(`❌ Yo'nalish #${args.routeId} topilmadi`);
      return;
    }
    const [created] = await deps.db.insert(filtersTable).values(args).returning();
    if (!created) throw new Error("filters insert hech narsa qaytarmadi");
    invalidateRoutesCache();
    await ctx.reply(`✅ f#${created.id} (${created.type}) #${created.routeId} ga qo'shildi`);
  });

  admin.command("del_filter", async (ctx) => {
    const id = parsePositiveId(ctx.match);
    if (id === null) {
      await ctx.reply("Format: /del_filter <id>");
      return;
    }
    const deleted = await deps.db.delete(filtersTable).where(eq(filtersTable.id, id)).returning({ id: filtersTable.id });
    invalidateRoutesCache();
    await ctx.reply(deleted.length > 0 ? `🗑 f#${id} o'chirildi` : `❌ f#${id} topilmadi`);
  });

  admin.command("vault", async (ctx) => {
    const args = parseVaultArgs(ctx.match);
    const own = ctx.message;
    const source = own?.reply_to_message ?? (own && pickImageFile(own) ? own : undefined);

    if (!source && !args.title && !args.note) {
      const items = await listVaultItems(deps, 10);
      if (items.length === 0) {
        await ctx.reply("Vault bo'sh. Saqlash: xabarga reply qilib /vault [sarlavha | izoh #teg]");
        return;
      }
      const lines = items.map(
        (i) => `<b>#${i.id}</b> ${escapeHtml(i.title)}${i.r2ImageKey ? " 🖼" : ""}${i.tags ? ` <i>#${escapeHtml(i.tags.replace(/,/g, " #"))}</i>` : ""}`,
      );
      await replyChunks(ctx, `🗄 <b>Oxirgi vault elementlari</b>\n${lines.join("\n")}\n\n/build &lt;id&gt; — tayyor paket`);
      return;
    }

    const sourceText = source ? (source.text ?? source.caption ?? "") : "";
    // Rasm bilan birga yuborilgan "/vault ..." caption ning o'zi izoh emas.
    const ownIsSource = source === own;
    const text = ownIsSource ? "" : sourceText;
    const entities = source && !ownIsSource ? (source.entities ?? source.caption_entities) : undefined;
    const sourceUrl = extractFirstUrl(text, entities) ?? extractFirstUrl(ctx.match, undefined);
    const image = source ? await downloadImage(ctx, deps.env.BOT_TOKEN, source) : null;
    const note = [args.note, text].filter((part): part is string => Boolean(part)).join("\n\n") || null;

    const { item, indexed, imageSkipped } = await saveToVault(deps, {
      title: deriveTitle(args.title, text || (args.note ?? ""), sourceUrl),
      note,
      sourceUrl,
      tags: args.tags,
      image,
    });
    await ctx.reply(
      `✅ Vault #${item.id} saqlandi${imageSkipped ? " — 🛑 rasm saqlanmadi (R2 limiti)" : image ? " (rasm R2 da)" : ""}${indexed ? "" : " — ⚠️ vektor indeks keyinroq"}\n/build ${item.id}`,
      { reply_markup: new InlineKeyboard().text("📦 Build", `build:${item.id}`) },
    );
  });

  /** Uzoq AI chaqiruvi webhook ichida emas — QStash orqali alohida so'rovda bajariladi. */
  const enqueueBuild = async (ctx: Context, id: number, chatId: number, dedupSuffix: string): Promise<boolean> => {
    const payload: BuildJobPayload = { vaultId: id, chatId };
    try {
      await publishToQstash(deps.env, {
        url: `${deps.origin}/api/build-job`,
        body: payload,
        retries: 0,
        // publish 5xx da qayta urilsa ham bitta job (AI chaqiruvi ikki marta ketmasin).
        deduplicationId: `build-${id}-${chatId}-${dedupSuffix}`,
      });
      return true;
    } catch (error) {
      deps.waitUntil(reportError(deps.env, error, { where: "admin.build.enqueue", extra: { vaultId: id } }));
      await ctx.reply("❌ Navbatga qo'yib bo'lmadi (QStash). Xato logga yuborildi.");
      return false;
    }
  };

  admin.command("build", async (ctx) => {
    const id = parsePositiveId(ctx.match);
    if (id === null) {
      await ctx.reply("Format: /build <vault_id>");
      return;
    }
    if (!(await getVaultItem(deps, id))) {
      await ctx.reply(`❌ Vault #${id} topilmadi`);
      return;
    }
    if (await enqueueBuild(ctx, id, ctx.chat.id, String(ctx.message?.message_id ?? 0))) {
      await ctx.reply(`⏳ READY_TO_BUILD.md tayyorlanmoqda (vault #${id})…`);
    }
  });

  admin.callbackQuery(/^build:(\d{1,12})$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    const chatId = ctx.chat?.id;
    if (chatId === undefined || !(await getVaultItem(deps, id))) {
      await ctx.answerCallbackQuery({ text: `❌ Vault #${id} topilmadi` });
      return;
    }
    await ctx.answerCallbackQuery({ text: "⏳ Navbatga qo'yildi" });
    if (await enqueueBuild(ctx, id, chatId, `cb-${ctx.callbackQuery.id}`)) {
      await ctx.reply(`⏳ READY_TO_BUILD.md tayyorlanmoqda (vault #${id})…`);
    }
  });

  admin.command("find", async (ctx) => {
    const query = ctx.match.trim().slice(0, 500);
    if (!query) {
      await ctx.reply("Format: /find <so'rov>");
      return;
    }
    const [vault, radar] = await Promise.all([searchVault(deps, query, 5), searchRadar(deps, { query, limit: 5 })]);
    const lines = [`🔎 <b>${escapeHtml(query)}</b>`, "", `🗄 <b>Vault</b> (${vault.mode})`];
    if (vault.items.length === 0) lines.push("— topilmadi");
    for (const item of vault.items) lines.push(`<b>#${item.id}</b> ${escapeHtml(item.title)} — /build ${item.id}`);
    lines.push("", `📡 <b>Radar</b> (${radar.mode})`);
    if (radar.items.length === 0) lines.push("— topilmadi");
    for (const r of radar.items) {
      lines.push(`• <a href="${escapeHtml(r.url).replace(/"/g, "&quot;")}">${escapeHtml(r.title)}</a> [${r.category}] ⭐${r.stars}`);
    }
    await replyChunks(ctx, lines.join("\n"));
  });

  admin.command("del_vault", async (ctx) => {
    const id = parsePositiveId(ctx.match);
    if (id === null) {
      await ctx.reply("Format: /del_vault <id>");
      return;
    }
    await ctx.reply((await deleteVaultItem(deps, id)) ? `🗑 Vault #${id} o'chirildi` : `❌ Vault #${id} topilmadi`);
  });

  registerStatusHandlers(admin, deps);
  registerChannelHandlers(admin, deps);
  registerMenuHandlers(admin, deps);

  // Admin kanal/guruhdan post forward qilsa — ID sini aytamiz (route sozlash uchun qulay).
  admin.on("message", async (ctx) => {
    const origin = forwardOriginId(ctx.message);
    if (origin) {
      await ctx.reply(`📌 ${escapeHtml(origin.title)}: <code>${origin.id}</code>`, { parse_mode: "HTML" });
    }
  });
}
