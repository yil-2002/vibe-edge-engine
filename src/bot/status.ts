import type { Composer, Context } from "grammy";
import { isNotModifiedError } from "../lib/telegram";
import { reportError } from "../services/logger";
import { getSyncStatus, markSyncQueued, renderStatus, setLiveMessage, STATUS_REFRESH_DATA } from "../services/sync-progress";
import type { AppDeps } from "../types";

/** Holat xabarini yuboradi va uni jonli (runner yangilab turadigan) xabar qiladi. */
export async function openLiveStatus(ctx: Context, deps: AppDeps): Promise<void> {
  const view = renderStatus(await getSyncStatus(deps.db));
  const sent = await ctx.reply(view.text, { parse_mode: "HTML", reply_markup: view.reply_markup });
  if (ctx.chat && sent?.message_id) await setLiveMessage(deps.db, { chat_id: ctx.chat.id, message_id: sent.message_id });
}

/** Dispatch muvaffaqiyatli bo'lgach chaqiriladi. Holat xatosi sinxronni to'xtatmaydi. */
export async function followSync(ctx: Context, deps: AppDeps): Promise<void> {
  try {
    await markSyncQueued(deps.db);
    await openLiveStatus(ctx, deps);
  } catch (error) {
    deps.waitUntil(reportError(deps.env, error, { where: "status.follow" }));
  }
}

export function registerStatusHandlers<C extends Context>(admin: Composer<C>, deps: AppDeps): void {
  admin.command("status", async (ctx) => {
    await openLiveStatus(ctx, deps);
  });

  admin.callbackQuery(STATUS_REFRESH_DATA, async (ctx) => {
    const view = renderStatus(await getSyncStatus(deps.db));
    await ctx.answerCallbackQuery();
    try {
      await ctx.editMessageText(view.text, { parse_mode: "HTML", reply_markup: view.reply_markup });
    } catch (error) {
      if (!isNotModifiedError(error)) throw error;
    }
    const message = ctx.callbackQuery.message;
    if (message) await setLiveMessage(deps.db, { chat_id: message.chat.id, message_id: message.message_id });
  });
}
