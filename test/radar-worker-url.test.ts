import { describe, expect, it } from "vitest";
import { normalizeWorkerUrl } from "../scripts/radar/run";

describe("normalizeWorkerUrl", () => {
  it("sxemasiz hostga https qo'shadi", () => {
    expect(normalizeWorkerUrl("vibe.example.workers.dev")).toBe("https://vibe.example.workers.dev");
  });
  it("bo'shliq, qo'shtirnoq va oxirgi / ni tozalaydi", () => {
    expect(normalizeWorkerUrl('  "https://a.dev/"\n')).toBe("https://a.dev");
    expect(normalizeWorkerUrl("https://a.dev/base//")).toBe("https://a.dev/base");
  });
  it("http'ni saqlaydi", () => {
    expect(normalizeWorkerUrl("http://localhost:8787")).toBe("http://localhost:8787");
  });
  it("bo'sh yoki noto'g'ri qiymatda aniq xato beradi", () => {
    expect(() => normalizeWorkerUrl("")).toThrow(/bo'sh/);
    expect(() => normalizeWorkerUrl("ftp://a.dev")).toThrow(/protokol/);
    expect(() => normalizeWorkerUrl("https://exa mple")).toThrow(/noto'g'ri/);
  });
});
