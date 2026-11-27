import { and, eq, inArray } from "drizzle-orm";
import type { Api } from "grammy";
import type { Message, MessageEntity } from "grammy/types";
import { filters as filtersTable, routes as routesTable, type Filter, type Route } from "../db/schema";
import { publishToQstash } from "../lib/qstash";
import { isNotModifiedError } from "../lib/telegram";
import type { AlbumEntry, AppDeps, FlushAlbumPayload } from "../types";

/* ------------------------------------------------------------------ */
/* Sof (pure) mantiq — I/O siz, unit-testlanadi                         */
/* ------------------------------------------------------------------ */

export const TEXT_LIMIT = 4096;
export const CAPTION_LIMIT = 1024;
const MAX_PATTERN_LENGTH = 500;
/** Regex tekshiruvi uchun matn chegarasi — ReDoS va CPU limitdan himoya. */
const MAX_FILTER_INPUT = 8192;

const REGEX_LITERAL = /^\/(.+)\/([dgimsuy]*)$/s;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface CompiledPattern {
  regex: RegExp;
  isRegex: boolean;
}

/**
 * `/pattern/flags` ko'rinishi — regex; boshqa har qanday matn — katta-kichik harfga befarq oddiy so'z.
 * Yaroqsiz regex xato tashlaydi (admin buyruqda foydalanuvchiga ko'rsatiladi).
 */
export function compilePattern(pattern: string): CompiledPattern {
  if (pattern.length === 0) throw new Error("Pattern bo'sh bo'lishi mumkin emas");
  if (pattern.length > MAX_PATTERN_LENGTH) throw new Error(`Pattern ${MAX_PATTERN_LENGTH} belgidan uzun`);
  const literal = REGEX_LITERAL.exec(pattern);
  if (literal) {
    const flags = (literal[2] ?? "").replace(/g/g, "");
    return { regex: new RegExp(literal[1] ?? "", flags), isRegex: true };
  }
  return { regex: new RegExp(escapeRegex(pattern), "i"), isRegex: false };
}

/** Saqlangan filtr yaroqsiz bo'lib qolgan bo'lsa (masalan, qo'lda tahrirlangan) — uni e'tiborsiz qoldiramiz. */
function tryCompile(pattern: string): RegExp | null {
  try {
    return compilePattern(pattern).regex;
  } catch {
    return null;
  }
}

function withGlobal(regex: RegExp): RegExp {
  return new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
}

export type FilterLike = Pick<Filter, "type" | "pattern" | "replacement">;

export interface FilterResult {
  allowed: boolean;
  text: string;
  /** Qaysi filtr sabab bo'ldi (debug uchun). */
  reason: string | null;
}

/**
 * Tartib: blacklist (birortasi mos kelsa — bloklash) → whitelist (mavjud bo'lsa, kamida bittasi mos kelishi shart)
 * → replace (ketma-ket almashtirish).
 */
export function applyFilters(text: string, filters: readonly FilterLike[]): FilterResult {
  const subject = text.slice(0, MAX_FILTER_INPUT);

  for (const filter of filters) {
    if (filter.type !== "blacklist") continue;
    const regex = tryCompile(filter.pattern);
    if (regex?.test(subject)) return { allowed: false, text, reason: `blacklist:${filter.pattern}` };
  }

  const whitelist = filters.filter((f) => f.type === "whitelist");
  if (whitelist.length > 0) {
    const matched = whitelist.some((f) => tryCompile(f.pattern)?.test(subject) ?? false);
    if (!matched) return { allowed: false, text, reason: "whitelist:no-match" };
  }

  let result = text;
  for (const filter of filters) {
    if (filter.type !== "replace") continue;
    const regex = tryCompile(filter.pattern);
    if (!regex) continue;
    result = result.replace(withGlobal(regex), filter.replacement ?? "");
  }
  return { allowed: true, text: result, reason: null };
}

const LINK_PATTERN =
  /(?:https?:\/\/|tg:\/\/)\S+|\bwww\.\S+|\b(?:t\.me|telegram\.me|telegram\.dog)\/\S+|\b[\w-]{1,63}(?:\.[\w-]{1,63}){0,4}\.(?:com|net|org|io|me|dev|app|ai|uz|ru|co|xyz|info|link|ly|gg|tv)(?:\/\S*)?/gi;

/** Matndan havolalarni olib tashlaydi va bo'sh joylarni tartiblaydi. */
export function stripLinks(text: string): string {
  return text
    .replace(LINK_PATTERN, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Footer ni qo'shadi; limitdan oshsa asosiy matnni `…` bilan qisqartiradi, footer doim to'liq qoladi. */
export function appendFooter(text: string, footer: string | null | undefined, limit: number): string {
  const cleanFooter = footer?.trim();
  if (!cleanFooter) return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  const separator = text.length > 0 ? "\n\n" : "";
  const room = limit - cleanFooter.length - separator.length;
  if (room <= 0) return cleanFooter.slice(0, limit);
  const body = text.length > room ? `${text.slice(0, Math.max(0, room - 1))}…` : text;
  return `${body}${body.length > 0 ? separator : ""}${cleanFooter}`;
}

export function hasLinkEntities(entities: readonly MessageEntity[] | undefined): boolean {
  return entities?.some((e) => e.type === "url" || e.type === "text_link") ?? false;
}

export interface RouteOptions {
  removeLinks: boolean;
  customFooter: string | null;
}

export interface TransformResult {
  allowed: boolean;
  text: string;
  /** `true` bo'lsa original formatlash (entities) saqlanmaydi — yangi matn yuboriladi. */
  changed: boolean;
}

export function transformContent(
  original: string,
  route: RouteOptions,
  filters: readonly FilterLike[],
  linkEntities: boolean,
  limit: number,
): TransformResult {
  const filtered = applyFilters(original, filters);
  if (!filtered.allowed) return { allowed: false, text: original, changed: false };

  let text = filtered.text;
  if (route.removeLinks) text = stripLinks(text);
  text = appendFooter(text, route.customFooter, limit);

  const changed = text !== original || (route.removeLinks && linkEntities);
  return { allowed: true, text, changed };
}

/** Albom elementlarini Telegram dagi asl tartibda (message_id o'sish) va dublikatsiz qaytaradi. */
export function sortAlbumEntries(entries: readonly AlbumEntry[]): AlbumEntry[] {
  const unique = new Map<number, AlbumEntry>();
  for (const entry of entries) unique.set(entry.messageId, entry);
  return [...unique.values()].sort((a, b) => a.messageId - b.messageId);
}

/** Albomda caption odatda bitta elementda bo'ladi — o'shani topamiz. */
export function findCaptionIndex(entries: readonly AlbumEntry[]): number {
  return entries.findIndex((e) => e.caption !== null && e.caption.length > 0);
}

const CAPTION_MEDIA_KEYS = ["photo", "video", "animation", "audio", "document", "voice"] as const;

export function supportsCaption(message: Message): boolean {
  return CAPTION_MEDIA_KEYS.some((key) => message[key] !== undefined);
}

/* ------------------------------------------------------------------ */
/* KV kalitlari                                                         */
/* ------------------------------------------------------------------ */

const ALBUM_TTL_SECONDS = 300;
const MAPPING_TTL_SECONDS = 60 * 60 * 48;
const ALBUM_FLUSH_DELAY_SECONDS = 2;

export const albumPrefix = (sourceChatId: string, groupId: string): string => `album:${sourceChatId}:${groupId}:`;
const albumMarkerKey = (sourceChatId: string, groupId: string): string => `albumlock:${sourceChatId}:${groupId}`;
/** QStash qayta urinsa, allaqachon yuborilgan yo'nalishga albom qayta ketmasin. */
const albumDoneKey = (sourceChatId: string, groupId: string, routeId: number, messageIds: readonly number[]): string =>
  `albumdone:${sourceChatId}:${groupId}:${routeId}:${messageIds.join(",")}`;
/** 10s lik oyna: kechikib kelgan element (flush dan keyin) yangi publish oladi, QStash dedup uni yutib yubormaydi. */
const FLUSH_GENERATION_MS = 10_000;
const mappingKey = (sourceChatId: string, messageId: number, routeId: number): string =>
  `map:${sourceChatId}:${messageId}:${routeId}`;

/* ------------------------------------------------------------------ */
/* I/O                                                                  */
/* ------------------------------------------------------------------ */

export interface RouteWithFilters {
  route: Route;
  filters: Filter[];
}

/**
 * Izolyatsiya darajasidagi kesh: har bir xabar uchun D1 ga borilmaydi (yo'nalishi yo'q chatlar ham keshlanadi).
 * Admin o'zgarishlari shu izolyatsiyada darhol, boshqalarida ko'pi bilan ROUTES_CACHE_TTL_MS ichida ko'rinadi.
 */
const ROUTES_CACHE_TTL_MS = 30_000;
const ROUTES_CACHE_MAX = 500;
const routesCache = new Map<string, { expires: number; data: RouteWithFilters[] }>();

export function invalidateRoutesCache(): void {
  routesCache.clear();
}

export async function loadActiveRoutes(
  deps: AppDeps,
  sourceChatId: string,
  now: number = Date.now(),
): Promise<RouteWithFilters[]> {
  const cached = routesCache.get(sourceChatId);
  if (cached && cached.expires > now) return cached.data;

  const data = await queryActiveRoutes(deps, sourceChatId);
  if (routesCache.size >= ROUTES_CACHE_MAX) routesCache.clear();
  routesCache.set(sourceChatId, { expires: now + ROUTES_CACHE_TTL_MS, data });
  return data;
}

async function queryActiveRoutes(deps: AppDeps, sourceChatId: string): Promise<RouteWithFilters[]> {
  const routes = await deps.db
    .select()
    .from(routesTable)
    .where(and(eq(routesTable.sourceChatId, sourceChatId), eq(routesTable.isActive, true)));
  if (routes.length === 0) return [];

  const filterRows = await deps.db
    .select()
    .from(filtersTable)
    .where(
      inArray(
        filtersTable.routeId,
        routes.map((r) => r.id),
      ),
    );
  return routes.map((route) => ({ route, filters: filterRows.filter((f) => f.routeId === route.id) }));
}

function messageText(message: Message): { text: string; entities: MessageEntity[] | undefined; isText: boolean } {
  if (message.text !== undefined) return { text: message.text, entities: message.entities, isText: true };
  return { text: message.caption ?? "", entities: message.caption_entities, isText: false };
}

async function saveMapping(
  deps: AppDeps,
  sourceChatId: string,
  sourceMessageId: number,
  routeId: number,
  targetMessageId: number,
): Promise<void> {
  await deps.env.ALBUM_KV.put(mappingKey(sourceChatId, sourceMessageId, routeId), String(targetMessageId), {
    expirationTtl: MAPPING_TTL_SECONDS,
  });
}

/**
 * Telegram update ni qayta yuborsa (boshqa izolyatsiyaga), copy rejimida `map:` kaliti allaqachon bor —
 * xabar ikkinchi marta ketmaydi. Qo'shimcha KV write yo'q (faqat read). KV xatosi forward ni to'xtatmaydi.
 */
async function alreadyDelivered(deps: AppDeps, sourceChatId: string, messageId: number, routeId: number): Promise<boolean> {
  try {
    return (await deps.env.ALBUM_KV.get(mappingKey(sourceChatId, messageId, routeId))) !== null;
  } catch (error) {
    console.error("[forwarder] map-kalit KV xatosi", error instanceof Error ? error.name : "NonError");
    return false;
  }
}

async function forwardSingle(deps: AppDeps, api: Api, message: Message, item: RouteWithFilters): Promise<void> {
  const { route, filters } = item;
  const sourceChatId = String(message.chat.id);
  if (route.mode === "copy" && (await alreadyDelivered(deps, sourceChatId, message.message_id, route.id))) return;
  const { text, entities, isText } = messageText(message);
  const limit = isText ? TEXT_LIMIT : CAPTION_LIMIT;
  const result = transformContent(text, route, filters, hasLinkEntities(entities), limit);
  if (!result.allowed) return;

  if (route.mode === "forward") {
    await api.forwardMessage(route.targetChatId, sourceChatId, message.message_id);
    return;
  }

  let targetMessageId: number;
  if (!result.changed) {
    targetMessageId = (await api.copyMessage(route.targetChatId, sourceChatId, message.message_id)).message_id;
  } else if (isText) {
    if (result.text.trim().length === 0) return;
    const sent = await api.sendMessage(route.targetChatId, result.text, {
      link_preview_options: { is_disabled: route.removeLinks },
    });
    targetMessageId = sent.message_id;
  } else if (supportsCaption(message)) {
    targetMessageId = (
      await api.copyMessage(route.targetChatId, sourceChatId, message.message_id, { caption: result.text })
    ).message_id;
  } else {
    targetMessageId = (await api.copyMessage(route.targetChatId, sourceChatId, message.message_id)).message_id;
  }
  await saveMapping(deps, sourceChatId, message.message_id, route.id, targetMessageId);
}

async function bufferAlbumItem(deps: AppDeps, message: Message, mediaGroupId: string): Promise<void> {
  const sourceChatId = String(message.chat.id);
  const entry: AlbumEntry = {
    messageId: message.message_id,
    caption: message.caption ?? null,
    hasLinkEntities: hasLinkEntities(message.caption_entities),
  };
  const kv = deps.env.ALBUM_KV;
  await kv.put(`${albumPrefix(sourceChatId, mediaGroupId)}${message.message_id}`, JSON.stringify(entry), {
    expirationTtl: ALBUM_TTL_SECONDS,
  });

  const markerKey = albumMarkerKey(sourceChatId, mediaGroupId);
  if ((await kv.get(markerKey)) !== null) return;
  await kv.put(markerKey, "1", { expirationTtl: ALBUM_TTL_SECONDS });

  const payload: FlushAlbumPayload = { sourceChatId, mediaGroupId };
  await publishToQstash(deps.env, {
    url: `${deps.origin}/api/flush-album`,
    body: payload,
    delaySeconds: ALBUM_FLUSH_DELAY_SECONDS,
    // Parallel kelgan albom elementlari bir nechta publish qilsa ham, QStash bittasini qoldiradi.
    deduplicationId: `album-${sourceChatId}-${mediaGroupId}-${Math.floor(Date.now() / FLUSH_GENERATION_MS)}`,
    retries: 2,
  });
}

/** Har bir yo'nalish mustaqil: bittasining xatosi boshqalarini to'xtatmaydi. */
async function forEachRoute(
  items: RouteWithFilters[],
  where: string,
  action: (item: RouteWithFilters) => Promise<void>,
): Promise<void> {
  const results = await Promise.allSettled(items.map(action));
  const failures: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      const routeId = items[i]?.route.id;
      failures.push(`route#${routeId}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
    }
  });
  if (failures.length > 0) {
    const error = new Error(`${where}: ${failures.length} ta yo'nalishda xato — ${failures.join("; ")}`);
    error.name = "RouteDeliveryError";
    throw error;
  }
}

/** `channel_post` va guruhdagi `message` uchun kirish nuqtasi. */
export async function handleIncomingMessage(deps: AppDeps, api: Api, message: Message): Promise<void> {
  const routes = await loadActiveRoutes(deps, String(message.chat.id));
  if (routes.length === 0) return;

  if (message.media_group_id) {
    await bufferAlbumItem(deps, message, message.media_group_id);
    return;
  }
  await forEachRoute(routes, "forwardSingle", (item) => forwardSingle(deps, api, message, item));
}

/** `edited_channel_post` / `edited_message`: copy rejimidagi nusxani ham tahrirlaymiz. */
export async function handleEditedMessage(deps: AppDeps, api: Api, message: Message): Promise<void> {
  const sourceChatId = String(message.chat.id);
  const routes = (await loadActiveRoutes(deps, sourceChatId)).filter((r) => r.route.mode === "copy");
  if (routes.length === 0) return;

  const { text, entities, isText } = messageText(message);
  await forEachRoute(routes, "editMirror", async ({ route, filters }) => {
    const stored = await deps.env.ALBUM_KV.get(mappingKey(sourceChatId, message.message_id, route.id));
    if (stored === null) return;
    const targetMessageId = Number(stored);
    if (!Number.isInteger(targetMessageId)) return;

    const limit = isText ? TEXT_LIMIT : CAPTION_LIMIT;
    const result = transformContent(text, route, filters, hasLinkEntities(entities), limit);
    if (!result.allowed) return;

    const keepEntities = !result.changed;
    try {
      if (isText) {
        if (result.text.trim().length === 0) return;
        await api.editMessageText(route.targetChatId, targetMessageId, result.text, {
          ...(keepEntities && entities ? { entities } : {}),
          link_preview_options: { is_disabled: route.removeLinks },
        });
      } else if (supportsCaption(message)) {
        await api.editMessageCaption(route.targetChatId, targetMessageId, {
          caption: result.text,
          ...(keepEntities && entities ? { caption_entities: entities } : {}),
        });
      }
    } catch (error) {
      if (!isNotModifiedError(error)) throw error;
    }
  });
}

export type FlushOutcome = "flushed" | "already-flushed" | "no-routes";

/** Bufer hali ko'rinmayapti (KV list kechikishi) — QStash qayta urinishi uchun. */
export class AlbumNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlbumNotReadyError";
  }
}

async function readAlbumEntries(kv: KVNamespace, prefix: string): Promise<{ keys: string[]; entries: AlbumEntry[] }> {
  const listed = await kv.list({ prefix, limit: 100 });
  const keys = listed.keys.map((k) => k.name);
  const values = await Promise.all(keys.map((key) => kv.get<AlbumEntry>(key, "json")));
  const entries = values.filter((v): v is AlbumEntry => v !== null && typeof v.messageId === "number");
  return { keys, entries };
}

/** QStash 2s kechikish bilan chaqiradi: buferdagi albomni `copyMessages` / `forwardMessages` bilan yuboradi. */
export async function flushAlbum(deps: AppDeps, api: Api, payload: FlushAlbumPayload): Promise<FlushOutcome> {
  const { sourceChatId, mediaGroupId } = payload;
  const kv = deps.env.ALBUM_KV;
  const markerKey = albumMarkerKey(sourceChatId, mediaGroupId);
  const { keys, entries } = await readAlbumEntries(kv, albumPrefix(sourceChatId, mediaGroupId));

  if (entries.length === 0) {
    if ((await kv.get(markerKey)) !== null) {
      throw new AlbumNotReadyError(`Albom ${mediaGroupId} buferi hali ko'rinmayapti`);
    }
    return "already-flushed";
  }

  const sorted = sortAlbumEntries(entries);
  const messageIds = sorted.map((e) => e.messageId);
  const captionIndex = findCaptionIndex(sorted);
  const captionEntry = captionIndex >= 0 ? sorted[captionIndex] : undefined;
  const routes = await loadActiveRoutes(deps, sourceChatId);

  await forEachRoute(routes, "flushAlbum", async ({ route, filters }) => {
    const doneKey = albumDoneKey(sourceChatId, mediaGroupId, route.id, messageIds);
    if ((await kv.get(doneKey)) !== null) return;
    await deliverAlbum(route, filters, () => kv.put(doneKey, "1", { expirationTtl: ALBUM_TTL_SECONDS }));
  });

  await Promise.all([...keys.map((key) => kv.delete(key)), kv.delete(markerKey)]);
  return routes.length === 0 ? "no-routes" : "flushed";

  /** `markDone` yuborishdan darhol keyin — keyingi qadam (caption tahriri) xato bersa ham albom qayta ketmaydi. */
  async function deliverAlbum(route: Route, filters: Filter[], markDone: () => Promise<void>): Promise<void> {
    const result = transformContent(
      captionEntry?.caption ?? "",
      route,
      filters,
      captionEntry?.hasLinkEntities ?? false,
      CAPTION_LIMIT,
    );
    if (!result.allowed) return;

    if (route.mode === "forward") {
      await api.forwardMessages(route.targetChatId, sourceChatId, messageIds);
      await markDone();
      return;
    }

    const copied = await api.copyMessages(route.targetChatId, sourceChatId, messageIds);
    await markDone();
    await Promise.all(
      copied.map((target, i) => {
        const sourceId = messageIds[i];
        return sourceId === undefined
          ? Promise.resolve()
          : saveMapping(deps, sourceChatId, sourceId, route.id, target.message_id);
      }),
    );

    if (!result.changed) return;
    const editIndex = captionIndex >= 0 ? captionIndex : 0;
    const target = copied[editIndex];
    if (!target || (captionIndex < 0 && result.text.length === 0)) return;
    try {
      await api.editMessageCaption(route.targetChatId, target.message_id, { caption: result.text });
    } catch (error) {
      if (!isNotModifiedError(error)) throw error;
    }
  }
}
