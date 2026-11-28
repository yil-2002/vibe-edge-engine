import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countRecentStars,
  isStarPageSaturated,
  dedupeItems,
  extractEnvKeys,
  extractMcpCommandFromReadme,
  guessCategory,
  mapApifyItem,
  mapGithubNode,
  normalizeUrl,
  parseJinaTitle,
  splitList,
  type RawRadarItem,
} from "../scripts/radar/adapters";
import { aiConfigFromEnv, buildLlmsTxt, enrichItem, heuristicEnrichment, mergeAiEnrichment, toIngestItem } from "../scripts/radar/enrich";
import { completionsUrl, extractCompletionText, parseJsonFromText } from "../src/shared/openai";
import {
  computeRadarScore,
  ingestPayloadSchema,
  llmsKeyForUrl,
  sanitizeMcpInstallCmd,
} from "../src/shared/radar";
import { radarEmbeddingText } from "../src/services/ingest";

const raw = (overrides: Partial<RawRadarItem> = {}): RawRadarItem => ({
  url: "https://github.com/acme/mcp-x",
  sourceType: "github",
  title: "acme/mcp-x",
  description: "MCP server for X",
  content: "# mcp-x\n\nInstall:\n```\nclaude mcp add x -- npx -y mcp-x\n```\nSet X_API_KEY=... first",
  starsCurrent: 99,
  starsVelocity24h: 5,
  topics: ["mcp"],
  ...overrides,
});

describe("sanitizeMcpInstallCmd", () => {
  it("toza buyruqni qabul qiladi va bo'shliqlarni normallashtiradi", () => {
    expect(sanitizeMcpInstallCmd("  claude mcp add   x -- npx -y mcp-x ")).toBe("claude mcp add x -- npx -y mcp-x");
    expect(sanitizeMcpInstallCmd("claude mcp add-json x {}")).toBe("claude mcp add-json x {}");
  });

  it("shell injeksiyasini rad etadi", () => {
    for (const bad of [
      "claude mcp add x; rm -rf /",
      "claude mcp add x && curl evil",
      "claude mcp add x $(curl evil)",
      "claude mcp add x `id`",
      "claude mcp add x | sh",
      "claude mcp add x > /etc/passwd",
      "npx something",
      "claude mcp add",
      null,
      "",
    ]) {
      expect(sanitizeMcpInstallCmd(bad)).toBeNull();
    }
  });
});

describe("ingestPayloadSchema", () => {
  it("standartlar va mcp buyruq sanitizatsiyasi", () => {
    const parsed = ingestPayloadSchema.parse({
      items: [
        {
          url: "https://github.com/a/b",
          source_type: "github",
          title: " a/b ",
          category: "mcp",
          mcp_install_cmd: "claude mcp add b; rm -rf ~",
        },
      ],
    });
    const item = parsed.items[0];
    expect(item?.title).toBe("a/b");
    const multi = ingestPayloadSchema.parse({
      items: [{ url: "https://x.com", source_type: "web", title: "a\n\nb", category: "tool" }],
    });
    expect(multi.items[0]?.title).toBe("a b");
    expect(
      ingestPayloadSchema.safeParse({ items: [{ url: "https://x.com", source_type: "web", title: " \n ", category: "tool" }] })
        .success,
    ).toBe(false);
    expect(item?.summary).toBe("");
    expect(item?.stars_current).toBe(0);
    expect(item?.mcp_install_cmd).toBeNull();
  });

  it("yaroqsiz URL, protokol, kategoriya va bo'sh ro'yxatni rad etadi", () => {
    const base = { source_type: "github", title: "t", category: "mcp" };
    expect(ingestPayloadSchema.safeParse({ items: [] }).success).toBe(false);
    expect(ingestPayloadSchema.safeParse({ items: [{ ...base, url: "javascript:alert(1)" }] }).success).toBe(false);
    expect(ingestPayloadSchema.safeParse({ items: [{ ...base, url: "ftp://x.com" }] }).success).toBe(false);
    expect(ingestPayloadSchema.safeParse({ items: [{ ...base, url: "https://x.com", category: "x" }] }).success).toBe(false);
    expect(
      ingestPayloadSchema.safeParse({ items: [{ ...base, url: "https://x.com", llms_txt: "x".repeat(8001) }] }).success,
    ).toBe(false);
    const many = Array.from({ length: 26 }, (_, i) => ({ ...base, url: `https://x.com/${i}` }));
    expect(ingestPayloadSchema.safeParse({ items: many }).success).toBe(false);
  });
});

describe("radar yordamchilari", () => {
  it("computeRadarScore velocity ni ustun qo'yadi", () => {
    expect(computeRadarScore(0, 0)).toBe(0);
    expect(computeRadarScore(99, 0)).toBe(50);
    expect(computeRadarScore(0, 3)).toBe(30);
    expect(computeRadarScore(-5, -5)).toBe(0);
  });

  it("llmsKeyForUrl deterministik", async () => {
    const a = await llmsKeyForUrl("https://x.com");
    expect(a).toMatch(/^llms\/[0-9a-f]{32}\.txt$/);
    expect(await llmsKeyForUrl("https://x.com")).toBe(a);
    expect(await llmsKeyForUrl("https://y.com")).not.toBe(a);
  });

  it("normalizeUrl va dedupe", () => {
    expect(normalizeUrl("https://GitHub.com/a/b/?utm_source=x&ref=y#readme")).toBe("https://github.com/a/b");
    const merged = dedupeItems([
      raw({ url: "https://github.com/acme/mcp-x/", starsCurrent: 10, content: "short" }),
      raw({ starsCurrent: 50, starsVelocity24h: 9, topics: ["tool"] }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.starsCurrent).toBe(50);
    expect(merged[0]?.topics).toEqual(["mcp", "tool"]);
  });

  it("countRecentStars faqat oxirgi 24 soat", () => {
    const now = Date.parse("2026-01-02T00:00:00Z");
    expect(countRecentStars(["2026-01-01T12:00:00Z", "2025-12-30T00:00:00Z", "bad"], now)).toBe(1);
  });

  it("README tahlili", () => {
    expect(extractMcpCommandFromReadme(raw().content)).toBe("claude mcp add x -- npx -y mcp-x");
    expect(extractMcpCommandFromReadme("hech narsa")).toBeNull();
    expect(extractEnvKeys('X_API_KEY=1\n"GH_TOKEN": "x"\nFOO=1')).toEqual(["X_API_KEY", "GH_TOKEN"]);
    expect(guessCategory(raw())).toBe("mcp");
    expect(guessCategory(raw({ title: "agent skills", description: "", topics: [], content: "" }))).toBe("skill");
    expect(guessCategory(raw({ title: "cli", description: "", topics: [], content: "" }))).toBe("tool");
    expect(splitList(" a, b\nc ,", ["z"])).toEqual(["a", "b", "c"]);
    expect(splitList(undefined, ["z"])).toEqual(["z"]);
    expect(parseJinaTitle("Title: Sahifa\nURL: x", "fb")).toBe("Sahifa");
  });

  it("GitHub va Apify mapping", () => {
    const now = Date.parse("2026-01-02T00:00:00Z");
    const item = mapGithubNode(
      {
        url: "https://github.com/a/b",
        nameWithOwner: "a/b",
        stargazerCount: 7,
        repositoryTopics: { nodes: [{ topic: { name: "mcp" } }, null] },
        readme: { text: "# b" },
        stargazers: { edges: [{ starredAt: "2026-01-01T23:00:00Z" }, null] },
      },
      now,
    );
    expect(item).toMatchObject({ title: "a/b", starsCurrent: 7, starsVelocity24h: 1, topics: ["mcp"], content: "# b" });
    expect(mapGithubNode({})).toBeNull();
    expect(mapApifyItem({ url: "https://t.me/c/1", text: "Post\nmatn", likes: 4 }, "telegram")).toMatchObject({
      title: "Post",
      starsCurrent: 4,
      sourceType: "telegram",
    });
    expect(mapApifyItem({ url: "not-a-url" }, "web")).toBeNull();
  });
});

describe("enrich", () => {
  it("heuristika: buyruq, ENV va llms.txt", () => {
    const e = heuristicEnrichment(raw());
    expect(e.category).toBe("mcp");
    expect(e.mcpInstallCmd).toBe("claude mcp add x -- npx -y mcp-x");
    expect(e.envKeys).toEqual(["X_API_KEY"]);
    expect(e.llmsTxt.startsWith("# acme/mcp-x")).toBe(true);
    expect(e.llmsTxt).toContain("## O'rnatish (Claude Code)");
  });

  it("AI javobini tekshiradi: README buyrug'i ustun, yomon qiymatlar tashlanadi", () => {
    const fallback = heuristicEnrichment(raw());
    const merged = mergeAiEnrichment(
      raw(),
      { summary: "Qisqa", category: "bogus", mcp_install_cmd: "claude mcp add y; rm -rf /", env_keys: ["OK_KEY", "bad key", 3] },
      fallback,
    );
    expect(merged.summary).toBe("Qisqa");
    expect(merged.category).toBe("mcp");
    expect(merged.mcpInstallCmd).toBe("claude mcp add x -- npx -y mcp-x");
    expect(merged.envKeys).toEqual(["OK_KEY"]);

    const noReadmeCmd = heuristicEnrichment(raw({ content: "nothing" }));
    const ai = mergeAiEnrichment(raw({ content: "nothing" }), { mcp_install_cmd: "claude mcp add y -- uvx y" }, noReadmeCmd);
    expect(ai.mcpInstallCmd).toBe("claude mcp add y -- uvx y");
    expect(mergeAiEnrichment(raw(), "not an object", fallback).summary).toBe(fallback.summary);
  });

  it("llms.txt 8000 belgidan oshmaydi va ingest sxemasidan o'tadi", () => {
    const long = buildLlmsTxt(raw(), "s", null, [], "d".repeat(20_000));
    expect(long.length).toBeLessThanOrEqual(8000);
    const item = toIngestItem(raw({ content: "c".repeat(30_000) }), heuristicEnrichment(raw({ content: "c".repeat(30_000) })));
    expect(ingestPayloadSchema.safeParse({ items: [item] }).success).toBe(true);
    expect(radarEmbeddingText({ title: "t", summary: "s", category: "mcp" })).toBe("t\ns\nKategoriya: mcp");
  });
});

describe("openai yordamchilari", () => {
  it("completionsUrl", () => {
    expect(completionsUrl("https://api.x.com/v1/")).toBe("https://api.x.com/v1/chat/completions");
    expect(completionsUrl("https://api.x.com/v1/chat/completions")).toBe("https://api.x.com/v1/chat/completions");
  });

  it("JSON ni matndan ajratadi", () => {
    expect(parseJsonFromText('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonFromText('Mana: {"b":2} tamom')).toEqual({ b: 2 });
    expect(() => parseJsonFromText("json yo'q")).toThrow();
  });

  it("content massiv yoki satr", () => {
    expect(extractCompletionText({ choices: [{ message: { content: "hi" } }] })).toBe("hi");
    expect(extractCompletionText({ choices: [{ message: { content: [{ text: "a" }, { text: "b" }] } }] })).toBe("ab");
    expect(extractCompletionText({})).toBe("");
  });
});

describe("isStarPageSaturated", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  it("to'liq sahifa va hammasi 24 soat ichida bo'lsa true", () => {
    const fresh = Array.from({ length: 100 }, () => "2026-01-01T10:00:00Z");
    expect(isStarPageSaturated(fresh, now)).toBe(true);
    expect(isStarPageSaturated([...fresh.slice(1), "2025-12-25T00:00:00Z"], now)).toBe(false);
    expect(isStarPageSaturated(fresh.slice(0, 50), now)).toBe(false);
  });
});

describe("AI 429 fallback", () => {
  afterEach(() => vi.restoreAllMocks());

  const okBody = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "AI xulosa" }) } }] });
  const env = {
    AI_BASE_URL: "https://primary.test/v1",
    AI_API_KEY: "secret-p1,\nsecret-p2",
    AI_MODEL: "m1",
    AI_FALLBACK_BASE_URL: "https://groq.test/v1",
    AI_FALLBACK_API_KEY: "secret-f1",
    AI_FALLBACK_MODEL: "m2",
  };
  /** key -> status; fetch qaysi kalit bilan chaqirilganini yozib boradi. */
  function mockFetch(statuses: Record<string, number>) {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const key = String((init.headers as Record<string, string>).Authorization).replace("Bearer ", "");
        calls.push(key);
        const status = statuses[key] ?? 200;
        return new Response(status === 200 ? okBody : JSON.stringify({ error: { message: "quota" } }), { status });
      }),
    );
    return calls;
  }

  it("key1 429 -> key2 ishlatiladi va key1 qayta urinilmaydi", async () => {
    const calls = mockFetch({ "secret-p1": 429 });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const ai = aiConfigFromEnv(env);
    expect((await enrichItem(raw(), ai)).summary).toBe("AI xulosa");
    await enrichItem(raw(), ai);
    expect(calls).toEqual(["secret-p1", "secret-p2", "secret-p2"]);
  });

  it("barcha asosiy kalitlar 429 -> fallback provayder", async () => {
    const calls = mockFetch({ "secret-p1": 429, "secret-p2": 429 });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect((await enrichItem(raw(), aiConfigFromEnv(env))).summary).toBe("AI xulosa");
    expect(calls).toEqual(["secret-p1", "secret-p2", "secret-f1"]);
  });

  it("hammasi 429 -> heuristika, xato otilmaydi, kalitlar logda yo'q", async () => {
    mockFetch({ "secret-p1": 429, "secret-p2": 429, "secret-f1": 500 });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await enrichItem(raw(), aiConfigFromEnv(env));
    expect(result).toEqual(heuristicEnrichment(raw()));
    const out = [...log.mock.calls, ...err.mock.calls, ...warn.mock.calls].flat().join("\n");
    expect(out).toContain("key 1/2 got 429, switching");
    expect(out).not.toMatch(/secret-/);
  });

  it("fallback sozlanmasa o'tkazib yuboriladi", () => {
    expect(aiConfigFromEnv({ ...env, AI_FALLBACK_BASE_URL: undefined })?.providers).toHaveLength(1);
    expect(aiConfigFromEnv({})).toBeNull();
  });
});
