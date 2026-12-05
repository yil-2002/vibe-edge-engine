import { and, eq, inArray, isNull } from "drizzle-orm";
import { InlineKeyboard, type Composer, type Context } from "grammy";
import { filters as filtersTable, routes as routesTable } from "../db/schema";
import { escapeHtml } from "../lib/telegram";
import { reportError } from "../services/logger";
import { invalidateRoutesCache } from "../services/forwarder";
import {
  getSyncMap,
  pairKey,
  removeSyncPair,
  triggerGithubSync,
  type DispatchResult,
  type SyncPair,
  type SyncTarget,
} from "../services/sync";
import type { AppDeps } from "../types";
import { followSync } from "./status";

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

/** 📊 Juftliklar ekrani: faol Manba → Manzil ro'yxati, 🗑 O'chirish, 🔄 Hozir sinxronlash. */
export function renderChannelsMenu(pairs: SyncPair[]): { text: string; reply_markup: InlineKeyboard } {
  const kb = new InlineKeyboard();
  const lines = ["📊 <b>Juftliklar</b> (Manba → Manzil)", ""];
  if (pairs.length === 0) lines.push("Hozircha juftlik yo'q. Asosiy menyuda 📥 Manba va 🎯 Manzil ni tanlab ▶️ Boshlash ni bosing.");
  pairs.forEach((p, i) => {
    const label = p.label ? ` — ${escapeHtml(p.label)}` : "";
    lines.push(`${i + 1}. <code>${p.source}</code> → ${formatTarget(p.target)}${label}`);
    kb.text(`🗑 O'chirish #${i + 1}`, `ch:del:${pairKey(p)}`).row();
  });
  kb.text("🔄 Hozir sinxronlash", "ch:sync").row();
  kb.text("⬅️ Orqaga", "m:home");
  return { text: lines.join("\n"), reply_markup: kb };
}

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

  /** Juftlik o'chirilganda ▶️ Boshlash yaratgan mos forwarder marshruti va filtrlari ham o'chiriladi. */
  const removeMatchingRoutes = async (key: string): Promise<void> => {
    const [source, target] = key.split(":");
    if (!source || !target || target === "me") return;
    const matched = await deps.db
      .select({ id: routesTable.id })
      .from(routesTable)
      .where(
        and(
          eq(routesTable.sourceChatId, source),
          eq(routesTable.targetChatId, target),
          // Faqat ▶️ Boshlash yaratadigan ko'rinishdagi marshrut — /add_route bilan sozlanganlarga tegmaymiz.
          eq(routesTable.mode, "copy"),
          eq(routesTable.removeLinks, false),
          isNull(routesTable.customFooter),
        ),
      );
    if (matched.length === 0) return;
    const ids = matched.map((r) => r.id);
    await deps.db.delete(filtersTable).where(inArray(filtersTable.routeId, ids));
    await deps.db.delete(routesTable).where(inArray(routesTable.id, ids));
    invalidateRoutesCache();
  };

  admin.command("channels", async (ctx) => {
    await showMenu(ctx);
  });

  admin.command("sync", async (ctx) => {
    const text = await runGithubSync(deps);
    await ctx.reply(text);
    if (text === SYNC_STARTED_TEXT) await followSync(ctx, deps);
  });

  admin.callbackQuery(/^ch:/, async (ctx) => {
    const data = ctx.callbackQuery.data;
    if (data === "ch:sync") {
      const text = await runGithubSync(deps);
      await ctx.answerCallbackQuery({ text: text.slice(0, 190) });
      if (text !== SYNC_STARTED_TEXT) await ctx.reply(text);
      else await followSync(ctx, deps);
      return;
    }
    if (data.startsWith("ch:del:")) {
      const key = data.slice("ch:del:".length);
      await removeSyncPair(kv, key);
      await removeMatchingRoutes(key);
      await ctx.answerCallbackQuery({ text: "🗑 O'chirildi" });
      await showMenu(ctx, true);
      return;
    }
    await ctx.answerCallbackQuery();
  });
}
