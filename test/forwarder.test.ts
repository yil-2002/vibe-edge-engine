import { describe, expect, it } from "vitest";
import type { Message } from "grammy/types";
import {
  appendFooter,
  applyFilters,
  compilePattern,
  findCaptionIndex,
  hasLinkEntities,
  sortAlbumEntries,
  stripLinks,
  supportsCaption,
  transformContent,
  type FilterLike,
} from "../src/services/forwarder";

const noRoute = { removeLinks: false, customFooter: null };

describe("compilePattern", () => {
  it("oddiy so'z — registrga befarq, maxsus belgilar qochiriladi", () => {
    const { regex, isRegex } = compilePattern("a.b");
    expect(isRegex).toBe(false);
    expect(regex.test("A.B")).toBe(true);
    expect(regex.test("axb")).toBe(false);
  });

  it("/regex/flags — g flagi olib tashlanadi (test() holatsiz bo'lsin)", () => {
    const { regex, isRegex } = compilePattern("/re+klama/gi");
    expect(isRegex).toBe(true);
    expect(regex.flags).toBe("i");
    expect(regex.test("REEEKLAMA")).toBe(true);
  });

  it("yaroqsiz, bo'sh va juda uzun patternlarni rad etadi", () => {
    expect(() => compilePattern("/([/")).toThrow();
    expect(() => compilePattern("")).toThrow();
    expect(() => compilePattern("x".repeat(501))).toThrow();
  });
});

describe("applyFilters", () => {
  const filters: FilterLike[] = [
    { type: "blacklist", pattern: "reklama", replacement: null },
    { type: "whitelist", pattern: "/#(ai|mcp)/i", replacement: null },
    { type: "replace", pattern: "@oldchannel", replacement: "@newchannel" },
  ];

  it("blacklist bloklaydi", () => {
    expect(applyFilters("Reklama #ai", filters).allowed).toBe(false);
  });

  it("whitelist mos kelmasa bloklaydi", () => {
    const r = applyFilters("oddiy post", filters);
    expect(r.allowed).toBe(false);
    expect(r.reason).toBe("whitelist:no-match");
  });

  it("replace hamma uchrashuvlarni almashtiradi", () => {
    const r = applyFilters("#mcp @oldchannel va @OLDCHANNEL", filters);
    expect(r.allowed).toBe(true);
    expect(r.text).toBe("#mcp @newchannel va @newchannel");
  });

  it("buzilgan saqlangan filtr e'tiborsiz qoldiriladi", () => {
    const r = applyFilters("salom", [{ type: "blacklist", pattern: "/([/", replacement: null }]);
    expect(r.allowed).toBe(true);
  });
});

describe("stripLinks / appendFooter", () => {
  it("havolalar va t.me linklarni olib tashlaydi", () => {
    expect(stripLinks("Ko'ring https://x.com/a va t.me/kanal hamda example.uz/p")).toBe("Ko'ring va hamda");
    expect(stripLinks("satr1\n\n\n\nsatr2 www.site.io")).toBe("satr1\n\nsatr2");
    expect(stripLinks("docs.api.example.com/x tayyor")).toBe("tayyor");
  });

  it("stripLinks patologik kirishda tez (10ms CPU)", () => {
    for (const evil of ["a.".repeat(2048), "a-".repeat(2048), "a".repeat(4096)]) {
      const start = performance.now();
      stripLinks(evil);
      expect(performance.now() - start).toBeLessThan(10);
    }
  });

  it("footer qo'shadi va limitda matnni qisqartiradi, footer to'liq qoladi", () => {
    expect(appendFooter("post", "— @kanal", 100)).toBe("post\n\n— @kanal");
    expect(appendFooter("", "— @kanal", 100)).toBe("— @kanal");
    const out = appendFooter("x".repeat(50), "FOOTER", 20);
    expect(out.length).toBe(20);
    expect(out.endsWith("\n\nFOOTER")).toBe(true);
    expect(out).toContain("…");
    expect(appendFooter("y".repeat(30), null, 10)).toBe(`${"y".repeat(9)}…`);
  });
});

describe("transformContent", () => {
  it("o'zgarishsiz — changed=false (copyMessage asl formatlash bilan)", () => {
    expect(transformContent("salom", noRoute, [], false, 4096)).toEqual({ allowed: true, text: "salom", changed: false });
  });

  it("removeLinks + link entity — matn bir xil bo'lsa ham changed=true", () => {
    const r = transformContent("bu yerda", { removeLinks: true, customFooter: null }, [], true, 4096);
    expect(r.changed).toBe(true);
  });

  it("footer bilan changed=true", () => {
    const r = transformContent("post", { removeLinks: false, customFooter: "@me" }, [], false, 1024);
    expect(r).toEqual({ allowed: true, text: "post\n\n@me", changed: true });
  });

  it("filtr bloklasa allowed=false", () => {
    const r = transformContent("spam", noRoute, [{ type: "blacklist", pattern: "spam", replacement: null }], false, 4096);
    expect(r.allowed).toBe(false);
  });
});

describe("albom yordamchilari", () => {
  it("tartiblaydi va dublikatlarni olib tashlaydi", () => {
    const sorted = sortAlbumEntries([
      { messageId: 12, caption: null, hasLinkEntities: false },
      { messageId: 10, caption: "cap", hasLinkEntities: false },
      { messageId: 12, caption: null, hasLinkEntities: false },
    ]);
    expect(sorted.map((e) => e.messageId)).toEqual([10, 12]);
    expect(findCaptionIndex(sorted)).toBe(0);
    expect(findCaptionIndex([{ messageId: 1, caption: "", hasLinkEntities: false }])).toBe(-1);
  });

  it("link entity va caption qo'llashni aniqlaydi", () => {
    expect(hasLinkEntities([{ type: "url", offset: 0, length: 3 }])).toBe(true);
    expect(hasLinkEntities([{ type: "bold", offset: 0, length: 3 }])).toBe(false);
    expect(hasLinkEntities(undefined)).toBe(false);
    const photo = { photo: [{ file_id: "a", file_unique_id: "b", width: 1, height: 1 }] } as Partial<Message> as Message;
    const sticker = { text: "x" } as Partial<Message> as Message;
    expect(supportsCaption(photo)).toBe(true);
    expect(supportsCaption(sticker)).toBe(false);
  });
});
