import { Api, Bot } from "grammy";
import { telegramRetryTransformer } from "../lib/telegram";
import { handleEditedMessage, handleIncomingMessage } from "../services/forwarder";
import type { AppDeps } from "../types";
import { registerAdminHandlers } from "./admin";

/** getMe natijasi izolyatsiya darajasida keshlanadi — har so'rovda qayta chaqirilmaydi. */
const botInfoCache = new Map<string, Bot["botInfo"]>();

export const INTERNAL_ERROR_TEXT = "⚠️ Ichki xato yuz berdi. Xato logga yuborildi, birozdan keyin qayta urinib ko'ring.";

const RETRY_OPTIONS = { maxRetries: 3, maxRetryAfterSec: 20 } as const;

export function createApi(token: string): Api {
  const api = new Api(token);
  api.config.use(telegramRetryTransformer(RETRY_OPTIONS));
  return api;
}

export async function createBot(deps: AppDeps): Promise<Bot> {
  const token = deps.env.BOT_TOKEN;
  const cached = botInfoCache.get(token);
  const bot = new Bot(token, cached ? { botInfo: cached } : {});
  bot.api.config.use(telegramRetryTransformer(RETRY_OPTIONS));
  if (!cached) {
    await bot.init();
    botInfoCache.set(token, bot.botInfo);
  }

  // Shaxsiy chatda kutilmagan xato bo'lsa ham foydalanuvchi javobsiz qolmasin (xato webhook da logga ketadi).
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      if (ctx.chat?.type === "private") {
        await ctx.reply(INTERNAL_ERROR_TEXT).catch(() => undefined);
      }
      throw error;
    }
  });

  // Admin buyruqlari (private) va guruhdagi /id — forwarderdan oldin.
  registerAdminHandlers(bot, deps);

  bot.on("channel_post", (ctx) => handleIncomingMessage(deps, ctx.api, ctx.channelPost));
  bot.on("edited_channel_post", (ctx) => handleEditedMessage(deps, ctx.api, ctx.editedChannelPost));

  const groups = bot.chatType(["group", "supergroup"]);
  groups.on("message", (ctx) => handleIncomingMessage(deps, ctx.api, ctx.message));
  groups.on("edited_message", (ctx) => handleEditedMessage(deps, ctx.api, ctx.editedMessage));

  return bot;
}
