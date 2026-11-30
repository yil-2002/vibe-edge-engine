import { InlineKeyboard, type Composer, type Context } from "grammy";
import type { Message } from "grammy/types";
import { escapeHtml } from "../lib/telegram";
import { reportError } from "../services/logger";
import {
  addSyncPair,
  clearSyncWizard,
  getSyncMap,
  getSyncWizard,
  pairKey,
  parseChatRef,
  removeSyncPair,
  setSyncWizard,
  triggerGithubSync,
  type DispatchResult,
  type SyncPair,
  type SyncTarget,
} from "../services/sync";
import type { AppDeps } from "../types";

export const SYNC_STARTED_TEXT = "🔄 Sinxronizatsiya ishga tushirildi.";

/** Dispatch xatosini sabab va tuzatish yo'li bilan (sirsiz) tushuntiradi. */
export function formatDispatchError(result: Extract<DispatchResult, { ok: false }>): string {
  const lines = [`❌ GitHub dispatch xatosi: HTTP ${result.status ?? "?"}${result.repo ? ` (${result.repo})` : ""}`];
  if (result.message) lines.push(`GitHub: ${result.message}`);
  if (result.status === 403) {
    lines.push(
      `Token repoga kiradi, lekin ruxsati yetarli emas. /dispatches (repository_dispatch) uchun fine-grained PAT da Contents: Read and write kerak (Actions: write emas)${result.acceptedPermissions ? `; GitHub kutgan: ${result.acceptedPermissions}` : ""}. Classic PAT bo'lsa — repo (yoki public_repo) scope.`,
    );
  } else if (result.status === 404) {
    lines.push("GITHUB_REPO noto'g'ri yoki token bu repoga kira olmaydi (fine-grained PAT ga repo qo'shilmagan).");
  } else if (result.status === 401) {
    lines.push("GITHUB_PAT yaroqsiz yoki muddati tugagan.");
  }
  return lines.join("\n");
}

/** GitHub runner ni ishga tushiradi va foydalanuvchiga ko'rsatiladigan matnni qaytaradi. */
export async function runGithubSync(deps: AppDeps): Promise<string> {
  try {
    const result = await triggerGithubSync(deps.env);
    if (result.ok) return SYNC_STARTED_TEXT;
    if (result.reason === "not_configured") return "⚠️ GITHUB_PAT yoki GITHUB_REPO sozlanmagan (wrangler secret put ...).";
    return formatDispatchError(result);
  } catch (error) {
    deps.waitUntil(reportError(deps.env, error, { where: "admin.sync" }));
    return "❌ GitHub ga ulanib bo'lmadi. Xato logga yuborildi.";
  }
}

function formatTarget(target: SyncTarget): string {
  return target === "me" ? "📥 Saved Messages" : `<code>${target}</code>`;
}

export function renderChannelsMenu(pairs: SyncPair[]): { text: string; reply_markup: InlineKeyboard } {
  const kb = new InlineKeyboard();
  const lines = ["🔗 <b>Sinxronizatsiya kanallari</b>", ""];
  if (pairs.length === 0) lines.push("Hozircha juftlik yo'q. ➕ Qo'shish ni bosing.");
  pairs.forEach((p, i) => {
    const label = p.label ? ` — ${escapeHtml(p.label)}` : "";
    lines.push(`${i + 1}. <code>${p.source}</code> → ${formatTarget(p.target)}${label}`);
    kb.text(`🗑 O'chirish #${i + 1}`, `ch:del:${pairKey(p)}`).row();
  });
  kb.text("➕ Qo'shish", "ch:add").text("🔄 Hozir sinxronlash", "ch:sync").row();
  kb.text("🧭 Marshrutlar", "m:routes").text("⬅️ Orqaga", "m:home");
  return { text: lines.join("\n"), reply_markup: kb };
}

const TARGET_PROMPT =
  "2/2. <b>Qabul qiluvchi joy:</b> tugmani bosing yoki boshqa kanal/guruh ID sini, post linkini (<code>https://t.me/c/…/…</code>) yuboring yoki undan post forward qiling.";

const targetKeyboard = (): InlineKeyboard =>
  new InlineKeyboard().text("📥 Saved Messages (me)", "ch:tgt:me").row().text("❌ Bekor qilish", "ch:cancel");

/** Forward qilingan kanal/guruh posti yoki matndagi link/ID → chat ID (+ nom). */
function extractChat(message: Message): { id: number; title?: string } | null {
  const origin = message.forward_origin;
  if (origin?.type === "channel") return { id: origin.chat.id, title: origin.chat.title };
  if (origin?.type === "chat") return { id: origin.sender_chat.id, title: origin.sender_chat.title };
  const id = message.text ? parseChatRef(message.text) : null;
  return id === null ? null : { id };
}

const ADD_ERRORS = {
  duplicate: "⚠️ Bu juftlik allaqachon bor.",
  same: "⚠️ Manba va qabul qiluvchi bir xil bo'lishi mumkin emas.",
  limit: "⚠️ Juftliklar soni chegarasiga yetildi.",
} as const;

/** `admin` — faqat avtorizatsiyadan o'tgan private chat composer i. */
export function registerChannelHandlers<C extends Context>(admin: Composer<C>, deps: AppDeps): void {
  const kv = deps.env.ALBUM_KV;

  const showMenu = async (ctx: Context, edit = false): Promise<void> => {
    const menu = renderChannelsMenu(await getSyncMap(kv));
    const opts = { parse_mode: "HTML" as const, reply_markup: menu.reply_markup };
    if (edit) {
      try {
        await ctx.editMessageText(menu.text, opts);
        return;
      } catch {
        // "message is not modified" va h.k. — yangi xabar yuboramiz
      }
    }
    await ctx.reply(menu.text, opts);
  };

  const finish = async (ctx: Context, chatId: number, source: number, target: SyncTarget, label?: string) => {
    const result = await addSyncPair(kv, { source, target, label });
    await clearSyncWizard(kv, chatId);
    await ctx.reply(result.ok ? `✅ Saqlandi: <code>${source}</code> → ${formatTarget(target)}` : ADD_ERRORS[result.reason], {
      parse_mode: "HTML",
    });
    await showMenu(ctx);
  };

  admin.command("channels", async (ctx) => {
    if (ctx.chat) await clearSyncWizard(kv, ctx.chat.id);
    await showMenu(ctx);
  });

  admin.command("sync", async (ctx) => {
    await ctx.reply(await runGithubSync(deps));
  });

  admin.callbackQuery(/^ch:/, async (ctx) => {
    const data = ctx.callbackQuery.data;
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return ctx.answerCallbackQuery();

    if (data === "ch:add") {
      await setSyncWizard(kv, chatId, { step: "source" });
      await ctx.answerCallbackQuery();
      await ctx.reply(
        "1/2. <b>Manba kanal:</b> kanalning istalgan post linkini (<code>https://t.me/c/1234567890/55</code>), <code>-100…</code> ID sini yuboring yoki undan post forward qiling.",
        { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("❌ Bekor qilish", "ch:cancel") },
      );
      return;
    }
    if (data === "ch:cancel") {
      await clearSyncWizard(kv, chatId);
      await ctx.answerCallbackQuery({ text: "Bekor qilindi" });
      await showMenu(ctx, true);
      return;
    }
    if (data === "ch:sync") {
      const text = await runGithubSync(deps);
      await ctx.answerCallbackQuery({ text: text.slice(0, 190) });
      if (text !== SYNC_STARTED_TEXT) await ctx.reply(text);
      return;
    }
    if (data === "ch:tgt:me") {
      const wizard = await getSyncWizard(kv, chatId);
      await ctx.answerCallbackQuery();
      if (wizard?.step !== "target") {
        await ctx.reply("⌛ Sessiya tugagan. /channels dan qaytadan boshlang.");
        return;
      }
      await finish(ctx, chatId, wizard.source, "me", wizard.label);
      return;
    }
    if (data.startsWith("ch:del:")) {
      await removeSyncPair(kv, data.slice("ch:del:".length));
      await ctx.answerCallbackQuery({ text: "🗑 O'chirildi" });
      await showMenu(ctx, true);
      return;
    }
    await ctx.answerCallbackQuery();
  });

  // Wizard faol bo'lsa — buyruq bo'lmagan xabarlar shu yerda ushlanadi.
  admin.on("message", async (ctx, next) => {
    const wizard = await getSyncWizard(kv, ctx.chat.id);
    if (!wizard || ctx.message.text?.startsWith("/")) return next();
    const chat = extractChat(ctx.message);
    if (!chat) {
      await ctx.reply("❌ Tanimadim. Post linki (<code>https://t.me/c/…/…</code>), <code>-100…</code> ID yoki forward yuboring.", {
        parse_mode: "HTML",
      });
      return;
    }
    if (wizard.step === "source") {
      await setSyncWizard(kv, ctx.chat.id, { step: "target", source: chat.id, ...(chat.title ? { label: chat.title } : {}) });
      await ctx.reply(`Manba: <code>${chat.id}</code>\n\n${TARGET_PROMPT}`, { parse_mode: "HTML", reply_markup: targetKeyboard() });
      return;
    }
    await finish(ctx, ctx.chat.id, wizard.source, chat.id, wizard.label);
  });
}
