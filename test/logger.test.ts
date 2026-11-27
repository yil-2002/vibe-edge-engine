import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildFixPrompt,
  describeError,
  formatErrorReport,
  locateSourceFrame,
  reportError,
} from "../src/services/logger";
import type { Env } from "../src/types";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("logger", () => {
  it("describeError har xil qiymatlar uchun", () => {
    expect(describeError(new TypeError("x"))).toMatchObject({ name: "TypeError", message: "x" });
    expect(describeError("satr")).toEqual({ name: "Error", message: "satr", stack: "" });
    expect(describeError({ a: 1 })).toEqual({ name: "NonError", message: '{"a":1}', stack: "" });
  });

  it("stack dan loyiha faylini topadi", () => {
    expect(locateSourceFrame("at f (/w/src/services/vault.ts:120:7)")).toBe("src/services/vault.ts:120");
    expect(locateSourceFrame("at node:internal")).toBeNull();
  });

  it("tuzatish prompti joy, xato va cheklovlarni o'z ichiga oladi", () => {
    const prompt = buildFixPrompt(
      { name: "Error", message: "boom", stack: "at x (src/index.ts:5:1)" },
      { where: "webhook", extra: { id: 1 } },
    );
    expect(prompt).toContain("Joy: webhook (src/index.ts:5)");
    expect(prompt).toContain("Xato: Error: boom");
    expect(prompt).toContain('"id": 1');
    expect(prompt).toContain("npm run typecheck && npm test");
  });

  it("HTML escaping va 4096 limit", () => {
    const small = formatErrorReport({ name: "E", message: "<b>&", stack: "" }, { where: "w" });
    expect(small.parseMode).toBe("HTML");
    expect(small.text).toContain("&lt;b&gt;&amp;");
    const big = formatErrorReport({ name: "E", message: "<".repeat(500), stack: "<".repeat(5000) }, { where: "w" });
    expect(big.text.length).toBeLessThanOrEqual(4096);
  });

  it("reportError LOG_CHAT_ID ga yuboradi, takrorini 60s throttle qiladi va hech qachon throw qilmaydi", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const env = { BOT_TOKEN: "t", LOG_CHAT_ID: "-100" } as Partial<Env> as Env;

    await reportError(env, new Error("unique-throttle-test"), { where: "test" });
    await reportError(env, new Error("unique-throttle-test"), { where: "test" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.telegram.org/bott/sendMessage");
    const body = JSON.parse(String(init?.body)) as { chat_id: string; text: string };
    expect(body.chat_id).toBe("-100");
    expect(body.text).toContain("unique-throttle-test");

    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new Error("offline")));
    await expect(reportError(env, new Error("other"), { where: "test" })).resolves.toBeUndefined();
  });
});
