import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { and, desc, eq, inArray, or, sql, type Column, type SQL } from "drizzle-orm";
import { z } from "zod";
import { radarItems, type RadarItem } from "../db/schema";
import { embedOne } from "../services/ai";
import { reportError } from "../services/logger";
import { buildVaultPackage, parseRadarVectorId, saveToVault, searchVault, VaultNotFoundError } from "../services/vault";
import type { VaultItem } from "../db/schema";
import { RADAR_CATEGORIES, type RadarCategory } from "../shared/radar";
import type { AppDeps } from "../types";

/* ------------------------------------------------------------------ */
/* So'rov mantiqi (MCP dan mustaqil — testlanadi)                       */
/* ------------------------------------------------------------------ */

export const SEARCH_DEFAULT_LIMIT = 8;
export const SEARCH_MAX_LIMIT = 20;
export const TRENDING_DEFAULT_LIMIT = 10;
export const TRENDING_MAX_LIMIT = 50;
/** MCP javobidagi bitta matn bloki chegarasi — klient kontekstini to'ldirib yubormaslik uchun. */
const MAX_TOOL_TEXT = 60_000;

export interface RadarSummary {
  id: number;
  title: string;
  url: string;
  category: RadarCategory;
  source_type: RadarItem["sourceType"];
  summary: string;
  stars: number;
  stars_24h: number;
  score: number;
  mcp_install_cmd: string | null;
  has_llms_txt: boolean;
}

export function toRadarSummary(row: RadarItem): RadarSummary {
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    category: row.category,
    source_type: row.sourceType,
    summary: row.summary.slice(0, 500),
    stars: row.starsCurrent,
    stars_24h: row.starsVelocity24h,
    score: row.score,
    mcp_install_cmd: row.mcpInstallCmd,
    has_llms_txt: row.llmsR2Key !== null,
  };
}

export function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(value)));
}

/** Vektor natijalarini ular kelgan (o'xshashlik) tartibida qaytaradi. */
export function orderByIds<T extends { id: number }>(rows: readonly T[], ids: readonly number[]): T[] {
  const order = new Map(ids.map((id, i) => [id, i]));
  return rows
    .filter((row) => order.has(row.id))
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

export interface SearchOptions {
  query: string;
  category?: RadarCategory | undefined;
  limit?: number | undefined;
}

export interface SearchResult {
  mode: "semantic" | "keyword";
  items: RadarSummary[];
}

/**
 * Registrga befarq qism-satr qidiruvi. LIKE emas: D1 da LIKE pattern 50 bayt bilan cheklangan,
 * `instr` da esa chegara yo'q va `%`/`_` maxsus belgilarini qochirish shart emas.
 */
function containsText(column: Column, needle: string): SQL {
  return sql`instr(lower(${column}), ${needle}) > 0`;
}

async function keywordSearch(deps: AppDeps, options: SearchOptions, limit: number): Promise<RadarItem[]> {
  const needle = options.query.trim().toLowerCase();
  const text = or(
    containsText(radarItems.title, needle),
    containsText(radarItems.summary, needle),
    containsText(radarItems.url, needle),
  );
  const where = options.category ? and(text, eq(radarItems.category, options.category)) : text;
  return deps.db.select().from(radarItems).where(where).orderBy(desc(radarItems.score)).limit(limit);
}

/** Avval semantik (Vectorize), natija bo'lmasa yoki xato bo'lsa — D1 LIKE qidiruvi. */
export async function searchRadar(deps: AppDeps, options: SearchOptions): Promise<SearchResult> {
  const limit = clampLimit(options.limit, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT);
  try {
    const vector = await embedOne(deps.env, options.query);
    const filter: VectorizeVectorMetadataFilter = options.category
      ? { kind: "radar", category: options.category }
      : { kind: "radar" };
    const result = await deps.env.VECTOR_INDEX.query(vector, { topK: limit, filter, returnMetadata: "none" });
    const ids = result.matches.map((m) => parseRadarVectorId(m.id)).filter((id): id is number => id !== null);
    if (ids.length > 0) {
      const rows = await deps.db.select().from(radarItems).where(inArray(radarItems.id, ids));
      const ordered = orderByIds(rows, ids);
      if (ordered.length > 0) return { mode: "semantic", items: ordered.map(toRadarSummary) };
    }
  } catch (error) {
    deps.waitUntil(reportError(deps.env, error, { where: "mcp.search_radar.vector", extra: { query: options.query } }));
  }
  const rows = await keywordSearch(deps, options, limit);
  return { mode: "keyword", items: rows.map(toRadarSummary) };
}

export async function getTrendingMcps(deps: AppDeps, limit?: number): Promise<RadarSummary[]> {
  const rows = await deps.db
    .select()
    .from(radarItems)
    .where(eq(radarItems.category, "mcp"))
    .orderBy(desc(radarItems.starsVelocity24h), desc(radarItems.score))
    .limit(clampLimit(limit, TRENDING_DEFAULT_LIMIT, TRENDING_MAX_LIMIT));
  return rows.map(toRadarSummary);
}

export type LlmsTxtResult =
  | { found: true; item: RadarSummary; content: string }
  | { found: false; reason: string };

export async function getLlmsTxt(deps: AppDeps, itemId: number): Promise<LlmsTxtResult> {
  const [row] = await deps.db.select().from(radarItems).where(eq(radarItems.id, itemId)).limit(1);
  if (!row) return { found: false, reason: `Radar elementi #${itemId} topilmadi` };
  if (!row.llmsR2Key) return { found: false, reason: `#${itemId} uchun llms.txt saqlanmagan` };
  const object = await deps.env.STORAGE.get(row.llmsR2Key);
  if (!object) return { found: false, reason: `llms.txt R2 da topilmadi (${row.llmsR2Key})` };
  return { found: true, item: toRadarSummary(row), content: await object.text() };
}

/* ------------------------------------------------------------------ */
/* MCP server                                                           */
/* ------------------------------------------------------------------ */

function truncate(text: string): string {
  return text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT - 1)}…` : text;
}

export function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text: truncate(text) }] };
}

export function jsonResult(value: unknown): CallToolResult {
  return textResult(JSON.stringify(value, null, 2));
}

export function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Kutilmagan xatoni logga yuborib, klientga qisqa xabar qaytaradi. */
async function guarded(deps: AppDeps, tool: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    deps.waitUntil(reportError(deps.env, error, { where: `mcp.${tool}` }));
    return errorResult(`${tool} bajarilmadi: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

export function createMcpServer(deps: AppDeps): McpServer {
  const server = new McpServer({ name: "vibe-edge-engine", version: "1.0.0" });

  server.registerTool(
    "search_radar",
    {
      title: "Radar qidiruvi",
      description:
        "Radar (GitHub/YouTube/web) topilmalari bo'yicha semantik qidiruv: MCP serverlar, skill lar, tool lar, promptlar. " +
        "Har bir natijada `claude mcp add` buyrug'i (bo'lsa) va llms.txt mavjudligi ko'rsatiladi.",
      inputSchema: {
        query: z.string().trim().min(1).max(500).describe("Qidiruv so'rovi (istalgan tilda)"),
        category: z.enum(RADAR_CATEGORIES).optional().describe("Kategoriya filtri"),
        limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional().describe("Natijalar soni (standart 8)"),
      },
      annotations: READ_ONLY,
    },
    ({ query, category, limit }) =>
      guarded(deps, "search_radar", async () => jsonResult(await searchRadar(deps, { query, category, limit }))),
  );

  server.registerTool(
    "get_trending_mcps",
    {
      title: "Trenddagi MCP lar",
      description: "So'nggi 24 soatda eng tez o'sayotgan MCP serverlar (yulduz tezligi bo'yicha) va ularning o'rnatish buyruqlari.",
      inputSchema: {
        limit: z.number().int().min(1).max(TRENDING_MAX_LIMIT).optional().describe("Natijalar soni (standart 10)"),
      },
      annotations: READ_ONLY,
    },
    ({ limit }) => guarded(deps, "get_trending_mcps", async () => jsonResult(await getTrendingMcps(deps, limit))),
  );

  server.registerTool(
    "get_llms_txt",
    {
      title: "llms.txt",
      description: "Radar elementi uchun R2 da saqlangan llms.txt hujjatini qaytaradi (o'rnatish, ENV, qisqa hujjat).",
      inputSchema: { item_id: z.number().int().positive().describe("radar_items.id") },
      annotations: READ_ONLY,
    },
    ({ item_id }) =>
      guarded(deps, "get_llms_txt", async () => {
        const result = await getLlmsTxt(deps, item_id);
        return result.found ? textResult(result.content) : errorResult(result.reason);
      }),
  );

  server.registerTool(
    "build_vault_package",
    {
      title: "READY_TO_BUILD.md",
      description:
        "Vault elementi + mos radar topilmalari + llms.txt hujjatlaridan Claude Code uchun to'liq READY_TO_BUILD.md yaratadi.",
      inputSchema: { vault_id: z.number().int().positive().describe("vault_items.id") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ vault_id }) =>
      guarded(deps, "build_vault_package", async () => {
        try {
          const pkg = await buildVaultPackage(deps, vault_id);
          return textResult(pkg.markdown);
        } catch (error) {
          if (error instanceof VaultNotFoundError) return errorResult(error.message);
          throw error;
        }
      }),
  );

  server.registerTool(
    "search_vault",
    {
      title: "Vault qidiruvi",
      description: "Saqlangan g'oyalar (vault) bo'yicha semantik qidiruv. Natijadagi id ni build_vault_package ga bering.",
      inputSchema: {
        query: z.string().trim().min(1).max(500).describe("Qidiruv so'rovi"),
        limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional().describe("Natijalar soni (standart 8)"),
      },
      annotations: READ_ONLY,
    },
    ({ query, limit }) =>
      guarded(deps, "search_vault", async () => {
        const result = await searchVault(deps, query, limit ?? SEARCH_DEFAULT_LIMIT);
        return jsonResult({ mode: result.mode, items: result.items.map(toVaultSummary) });
      }),
  );

  server.registerTool(
    "save_to_vault",
    {
      title: "Vault ga saqlash",
      description:
        "G'oya, havola yoki eslatmani vault ga saqlaydi (rasmsiz, AI chaqiruvisiz). Keyin build_vault_package bilan READY_TO_BUILD.md olinadi.",
      inputSchema: {
        title: z.string().trim().min(1).max(200).describe("Qisqa sarlavha"),
        note: z.string().trim().max(4000).optional().describe("Izoh / tafsilotlar"),
        url: z.url({ protocol: /^https?$/ }).max(2048).optional().describe("Manba havolasi"),
        tags: z
          .array(z.string().trim().regex(/^[\p{L}\p{N}_-]{1,40}$/u))
          .max(10)
          .optional()
          .describe("Teglar (# siz)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ title, note, url, tags }) =>
      guarded(deps, "save_to_vault", async () => {
        const { item, indexed } = await saveToVault(deps, {
          title,
          note: note || null,
          sourceUrl: url ?? null,
          tags: [...new Set((tags ?? []).map((t) => t.toLowerCase()))],
          image: null,
        });
        return jsonResult({ id: item.id, title: item.title, indexed });
      }),
  );

  return server;
}

export function toVaultSummary(item: VaultItem) {
  return {
    id: item.id,
    title: item.title,
    note: item.note ? item.note.slice(0, 300) : null,
    source_url: item.sourceUrl,
    tags: item.tags ? item.tags.split(",") : [],
    has_image: item.r2ImageKey !== null,
    created_at: item.createdAt instanceof Date ? item.createdAt.toISOString() : null,
  };
}

/**
 * Stateless Streamable HTTP: har so'rovga yangi server + transport (Worker izolyatsiyalari o'rtasida holat yo'q).
 * JSON javob rejimi — SSE oqimi ochilmaydi, Worker so'rovi tez yopiladi.
 */
export async function handleMcpRequest(deps: AppDeps, request: Request): Promise<Response> {
  const server = createMcpServer(deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 256 * 1024,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    deps.waitUntil(server.close());
  }
}
