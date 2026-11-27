import type { Context } from "grammy";
import type { Database } from "./db";

export interface Env {
  DB: D1Database;
  ALBUM_KV: KVNamespace;
  STORAGE: R2Bucket;
  VECTOR_INDEX: VectorizeIndex;
  AI: Ai;

  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  /** `/auth <parol>` orqali admin sessiyasini ochish uchun. */
  ADMIN_PASSWORD: string;
  /** Ixtiyoriy allowlist: vergul bilan ajratilgan Telegram user ID lar. Sozlanmasa — parolni bilgan har kim. */
  ADMIN_USER_IDS?: string;
  LOG_CHAT_ID: string;
  INTERNAL_API_SECRET: string;
  QSTASH_TOKEN: string;
  QSTASH_CURRENT_SIGNING_KEY: string;
  QSTASH_NEXT_SIGNING_KEY?: string;
  AI_BASE_URL: string;
  AI_API_KEY: string;
  AI_MODEL: string;
  /** `/sync` uchun: `repository_dispatch` huquqli GitHub token (fine-grained: Contents RW). */
  GITHUB_PAT?: string;
  /** Sinxronizator reposi, masalan `username/anim-studio`. */
  GITHUB_REPO?: string;
}

/** Har bir so'rov uchun umumiy bog'liqliklar. */
export interface AppDeps {
  env: Env;
  db: Database;
  /** Javobdan keyin fon ishlarini davom ettirish (log yuborish va h.k.). */
  waitUntil: (promise: Promise<unknown>) => void;
  /** Worker ning ommaviy manzili (QStash callback lar uchun), masalan `https://x.workers.dev`. */
  origin: string;
}

export type BotContext = Context & { deps: AppDeps };

export type HonoEnv = { Bindings: Env };

/** ALBUM_KV dagi bitta albom elementi. */
export interface AlbumEntry {
  messageId: number;
  caption: string | null;
  hasLinkEntities: boolean;
}

/** QStash orqali `/api/flush-album` ga keladigan tana. */
export interface FlushAlbumPayload {
  sourceChatId: string;
  mediaGroupId: string;
}

/** QStash orqali `/api/build-job` ga keladigan tana. */
export interface BuildJobPayload {
  vaultId: number;
  chatId: number;
}

export interface VectorMetadata extends Record<string, VectorizeVectorMetadata> {
  kind: "radar" | "vault";
  category: string;
}
