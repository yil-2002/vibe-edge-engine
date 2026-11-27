import { markUpdateSeen } from "../src/lib/dedup";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { clampLimit, handleMcpRequest, orderByIds, toRadarSummary } from "../src/mcp/server";
import { getDb } from "../src/db";
import type { RadarItem } from "../src/db/schema";
import type { AppDeps, Env } from "../src/types";

const SECRET = "internal-secret";

/** D1 ning har qanday chaqiruvi xato beradi — xato yo'llarini tekshirish uchun. */
function failingD1(): D1Database {
  const fail = (): never => {
    throw new Error("D1 unavailable");
  };
  return { prepare: fail, batch: fail, exec: fail, dump: fail, withSession: fail } as Partial<D1Database> as D1Database;
}

function makeEnv(): Env {
  return {
    DB: failingD1(),
    INTERNAL_API_SECRET: SECRET,
    WEBHOOK_SECRET: "hook",
    QSTASH_CURRENT_SIGNING_KEY: "k1",
    BOT_TOKEN: "",
    LOG_CHAT_ID: "",
  } as Partial<Env> as Env;
}

const ctx = {
  waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined),
  passThroughOnException: () => undefined,
  props: {},
} as Partial<ExecutionContext> as ExecutionContext;

function makeDeps(): AppDeps {
  const env = makeEnv();
  return { env, db: getDb(env.DB), origin: "https://w.test", waitUntil: (p) => void p.catch(() => undefined) };
}

function rpc(method: string, params: Record<string, unknown> = {}, id = 1): Request {
  return new Request("https://w.test/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${SECRET}`,
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

interface RpcResponse {
  result?: {
    tools?: Array<{ name: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }>;
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
    serverInfo?: { name: string };
  };
  error?: { message: string };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HTTP autentifikatsiya", () => {
  it("/webhook takroriy update_id ni qayta ishlamaydi", async () => {
    const init = () => ({
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "hook", "Content-Type": "application/json" },
      body: JSON.stringify({ update_id: 777_000_001 }),
    });
    markUpdateSeen(777_000_001); // birinchi yetkazish (bot.init tarmoqqa chiqmasligi uchun to'g'ridan-to'g'ri)
    const res = await app.request("/webhook", init(), makeEnv(), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, duplicate: true });
  });

  it("/webhook secret tokensiz 401", async () => {
    const res = await app.request("/webhook", { method: "POST", body: "{}" }, makeEnv(), ctx);
    expect(res.status).toBe(401);
  });

  it("/api/ingest Bearer siz yoki noto'g'ri Bearer bilan 401", async () => {
    expect((await app.request("/api/ingest", { method: "POST", body: "{}" }, makeEnv(), ctx)).status).toBe(401);
    const wrong = await app.request(
      "/api/ingest",
      { method: "POST", body: "{}", headers: { Authorization: "Bearer nope" } },
      makeEnv(),
      ctx,
    );
    expect(wrong.status).toBe(401);
  });

  it("/api/ingest yaroqsiz tana — 400, juda katta — 413", async () => {
    const headers = { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" };
    const bad = await app.request("/api/ingest", { method: "POST", body: '{"items":[]}', headers }, makeEnv(), ctx);
    expect(bad.status).toBe(400);
    const huge = await app.request(
      "/api/ingest",
      { method: "POST", body: "x".repeat(600 * 1024), headers },
      makeEnv(),
      ctx,
    );
    expect(huge.status).toBe(413);
  });

  it("/api/flush-album QStash imzosiz 401 (Bearer yetarli emas)", async () => {
    const res = await app.request(
      "/api/flush-album",
      { method: "POST", body: "{}", headers: { Authorization: `Bearer ${SECRET}` } },
      makeEnv(),
      ctx,
    );
    expect(res.status).toBe(401);
  });

  it("/mcp Bearer siz 401", async () => {
    const res = await app.request("/mcp", { method: "POST", body: "{}" }, makeEnv(), ctx);
    expect(res.status).toBe(401);
  });

  it("noma'lum yo'l 404", async () => {
    expect((await app.request("/nope", {}, makeEnv(), ctx)).status).toBe(404);
  });
});

describe("MCP server", () => {
  it("initialize va 4 ta tool ro'yxati", async () => {
    const init = await handleMcpRequest(
      makeDeps(),
      rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
    );
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as RpcResponse;
    expect(initBody.result?.serverInfo?.name).toBe("vibe-edge-engine");

    const list = await handleMcpRequest(makeDeps(), rpc("tools/list"));
    const body = (await list.json()) as RpcResponse;
    const tools = body.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "build_vault_package",
      "get_llms_txt",
      "get_trending_mcps",
      "save_to_vault",
      "search_radar",
      "search_vault",
    ]);
    const search = tools.find((t) => t.name === "search_radar");
    expect(search?.inputSchema.required).toEqual(["query"]);
    expect(Object.keys(search?.inputSchema.properties ?? {})).toEqual(["query", "category", "limit"]);
  });

  it("tool ichidagi kutilmagan xato isError natija bo'lib qaytadi (server yiqilmaydi)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await handleMcpRequest(makeDeps(), rpc("tools/call", { name: "get_trending_mcps", arguments: { limit: 3 } }));
    const body = (await res.json()) as RpcResponse;
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("get_trending_mcps bajarilmadi");
  });

  it("noto'g'ri argument — validatsiya xatosi", async () => {
    const res = await handleMcpRequest(makeDeps(), rpc("tools/call", { name: "get_llms_txt", arguments: { item_id: -1 } }));
    const body = (await res.json()) as RpcResponse;
    expect(body.result?.isError ?? Boolean(body.error)).toBe(true);
  });

  it("app orqali /mcp to'g'ri Bearer bilan ishlaydi", async () => {
    const req = rpc("tools/list");
    const res = await app.request(req.url, { method: "POST", headers: req.headers, body: await req.text() }, makeEnv(), ctx);
    expect(res.status).toBe(200);
  });
});

describe("MCP yordamchilari", () => {
  it("clampLimit", () => {
    expect(clampLimit(undefined, 8, 20)).toBe(8);
    expect(clampLimit(100, 8, 20)).toBe(20);
    expect(clampLimit(0, 8, 20)).toBe(1);
    expect(clampLimit(Number.NaN, 8, 20)).toBe(8);
  });

  it("orderByIds vektor tartibini saqlaydi va yo'qlarini tashlaydi", () => {
    expect(orderByIds([{ id: 1 }, { id: 2 }, { id: 3 }], [3, 1]).map((r) => r.id)).toEqual([3, 1]);
  });

  it("toRadarSummary", () => {
    const row: RadarItem = {
      id: 1,
      url: "https://x",
      sourceType: "github",
      title: "t",
      summary: "s".repeat(900),
      starsCurrent: 1,
      starsVelocity24h: 2,
      category: "mcp",
      mcpInstallCmd: null,
      llmsR2Key: "k",
      score: 3,
      updatedAt: new Date(0),
    };
    const s = toRadarSummary(row);
    expect(s.summary).toHaveLength(500);
    expect(s.has_llms_txt).toBe(true);
    expect(s.stars_24h).toBe(2);
  });
});
