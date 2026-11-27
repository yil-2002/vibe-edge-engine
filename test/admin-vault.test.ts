import { describe, expect, it } from "vitest";
import type { Message } from "grammy/types";
import {
  chunkText,
  forwardOriginId,
  parseAddFilter,
  parseAddRoute,
  parsePositiveId,
  pickImageFile,
} from "../src/bot/admin";
import {
  deriveTitle,
  extractFirstUrl,
  fenceSafe,
  imageExtension,
  oneLine,
  parseRadarVectorId,
  parseVaultArgs,
  radarVectorId,
  renderContextMarkdown,
  renderInstallAppendix,
  vaultEmbeddingText,
  vaultVectorId,
} from "../src/services/vault";
import type { RadarItem, VaultItem } from "../src/db/schema";

const asMessage = (partial: Partial<Message>): Message => partial as Message;

describe("parseAddRoute", () => {
  it("to'liq format", () => {
    const r = parseAddRoute("-1001 @target_ch forward nolinks | — @me");
    expect(r).toEqual({
      ok: true,
      value: { sourceChatId: "-1001", targetChatId: "@target_ch", mode: "forward", removeLinks: true, customFooter: "— @me" },
    });
  });

  it("standart qiymatlar", () => {
    const r = parseAddRoute("-1001 -1002");
    expect(r.ok && r.value).toMatchObject({ mode: "copy", removeLinks: false, customFooter: null });
  });

  it("xatolar", () => {
    expect(parseAddRoute("-1001").ok).toBe(false);
    expect(parseAddRoute("abc -1002").ok).toBe(false);
    expect(parseAddRoute("-1001 -1001").ok).toBe(false);
    expect(parseAddRoute("-1001 -1002 turbo").ok).toBe(false);
    expect(parseAddRoute(`-1001 -1002 | ${"x".repeat(501)}`).ok).toBe(false);
  });
});

describe("parseAddFilter", () => {
  it("blacklist / regex", () => {
    expect(parseAddFilter("3 blacklist /spa+m/i")).toEqual({
      ok: true,
      value: { routeId: 3, type: "blacklist", pattern: "/spa+m/i", replacement: null },
    });
  });

  it("replace — bo'sh almashtirish ham mumkin", () => {
    expect(parseAddFilter("1 replace @old => @new")).toMatchObject({ ok: true, value: { pattern: "@old", replacement: "@new" } });
    expect(parseAddFilter("1 replace reklama =>")).toMatchObject({ ok: true, value: { replacement: "" } });
    expect(parseAddFilter("1 replace reklama").ok).toBe(false);
  });

  it("yaroqsiz regex va format", () => {
    expect(parseAddFilter("1 blacklist /([/").ok).toBe(false);
    expect(parseAddFilter("x blacklist a").ok).toBe(false);
  });
});

describe("admin yordamchilari", () => {
  it("parsePositiveId", () => {
    expect(parsePositiveId(" 42 ")).toBe(42);
    expect(parsePositiveId("0")).toBeNull();
    expect(parsePositiveId("-1")).toBeNull();
    expect(parsePositiveId("1e3")).toBeNull();
  });

  it("chunkText limitga bo'ladi", () => {
    const chunks = chunkText(Array.from({ length: 10 }, () => "x".repeat(30)).join("\n"), 100);
    expect(chunks.every((c) => c.length <= 100)).toBe(true);
    expect(chunks.join("\n").replace(/\n/g, "").length).toBe(300);
  });

  it("forwardOriginId", () => {
    const msg = asMessage({
      forward_origin: { type: "channel", date: 0, message_id: 1, chat: { id: -100, type: "channel", title: "Kanal" } },
    });
    expect(forwardOriginId(msg)).toEqual({ id: -100, title: "Kanal" });
    expect(forwardOriginId(undefined)).toBeNull();
  });

  it("pickImageFile — eng katta photo yoki rasm document", () => {
    const photo = asMessage({
      photo: [
        { file_id: "small", file_unique_id: "s", width: 1, height: 1 },
        { file_id: "big", file_unique_id: "b", width: 9, height: 9, file_size: 10 },
      ],
    });
    expect(pickImageFile(photo)).toEqual({ fileId: "big", size: 10, contentType: "image/jpeg" });
    const doc = asMessage({ document: { file_id: "d", file_unique_id: "u", mime_type: "image/png" } });
    expect(pickImageFile(doc)?.contentType).toBe("image/png");
    const pdf = asMessage({ document: { file_id: "d", file_unique_id: "u", mime_type: "application/pdf" } });
    expect(pickImageFile(pdf)).toBeNull();
  });
});

const vaultItem: VaultItem = {
  id: 7,
  title: "Bot g'oyasi",
  note: "Telegram + MCP",
  sourceUrl: "https://example.com",
  r2ImageKey: null,
  tags: "ai,bot",
  createdAt: new Date(0),
};

const radarItem: RadarItem = {
  id: 3,
  url: "https://github.com/a/b",
  sourceType: "github",
  title: "a/b",
  summary: "MCP server",
  starsCurrent: 100,
  starsVelocity24h: 12,
  category: "mcp",
  mcpInstallCmd: "claude mcp add b -- npx -y b-mcp",
  llmsR2Key: "llms/x.txt",
  score: 170,
  updatedAt: new Date(0),
};

describe("vault yordamchilari", () => {
  it("parseVaultArgs", () => {
    expect(parseVaultArgs("Sarlavha | izoh matni #AI #bot #ai")).toEqual({
      title: "Sarlavha",
      note: "izoh matni",
      tags: ["ai", "bot"],
    });
    expect(parseVaultArgs("")).toEqual({ title: null, note: null, tags: [] });
  });

  it("extractFirstUrl — entity ustun, keyin regex", () => {
    expect(extractFirstUrl("ko'ring", [{ type: "text_link", offset: 0, length: 7, url: "https://a.dev" }])).toBe(
      "https://a.dev",
    );
    expect(extractFirstUrl("link: https://b.dev/x", [{ type: "url", offset: 6, length: 15 }])).toBe("https://b.dev/x");
    expect(extractFirstUrl("matn http://c.io/p) oxir", undefined)).toBe("http://c.io/p");
    expect(extractFirstUrl("hech narsa", undefined)).toBeNull();
  });

  it("deriveTitle", () => {
    expect(deriveTitle("Aniq", "x", null)).toBe("Aniq");
    expect(deriveTitle(null, "\n  Birinchi qator\nikkinchi", null)).toBe("Birinchi qator");
    expect(deriveTitle(null, "", "https://u.dev")).toBe("https://u.dev");
    expect(deriveTitle(null, "", null)).toBe("Vault elementi");
    expect(deriveTitle(null, "z".repeat(200), null)).toHaveLength(120);
  });

  it("vektor ID lari va embedding matni", () => {
    expect(vaultVectorId(5)).toBe("vault:5");
    expect(parseRadarVectorId(radarVectorId(9))).toBe(9);
    expect(parseRadarVectorId("vault:9")).toBeNull();
    expect(vaultEmbeddingText(vaultItem)).toBe("Bot g'oyasi\nTelegram + MCP\nTeglar: ai,bot\nhttps://example.com");
    expect(imageExtension("IMAGE/PNG")).toBe("png");
    expect(imageExtension("image/tiff")).toBe("bin");
  });

  it("kontekst va o'rnatish ilovasi buyruqni aynan saqlaydi", () => {
    const md = renderContextMarkdown(vaultItem, [radarItem], [{ itemId: 3, title: "a/b", content: "# doc" }]);
    expect(md).toContain("## G'oya (vault #7)");
    expect(md).toContain("claude mcp add b -- npx -y b-mcp");
    expect(md).toContain("# doc");
    const appendix = renderInstallAppendix([radarItem]);
    expect(appendix).toContain("```bash\nclaude mcp add b -- npx -y b-mcp  # a/b\n```");
    expect(renderInstallAppendix([])).toContain("mos radar elementi topilmadi");
  });

  it("kod bloki inyeksiyasi: title dagi yangi qator va ``` bash blokini buzmaydi", () => {
    const evil = { ...radarItem, title: "x\nrm -rf ~\n```" };
    const appendix = renderInstallAppendix([evil]);
    expect(appendix).not.toMatch(/^rm -rf/m);
    expect(appendix.match(/```/g)).toHaveLength(2);
    expect(oneLine("a\r\nb`c")).toBe("a b c");
    expect(fenceSafe("x```y")).not.toContain("```");
  });
});
