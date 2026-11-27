import { afterEach, describe, expect, it, vi } from "vitest";
import { backoffDelay, fetchWithRetry, parseRetryAfter } from "../src/shared/http";
import { withTelegramRetry, type TelegramResult } from "../src/lib/telegram";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("parseRetryAfter", () => {
  it("soniya va HTTP sana", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter("1.5")).toBe(1500);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("garbage")).toBeNull();
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10_000);
  });

  it("eksponensial backoff", () => {
    expect(backoffDelay(0, 500)).toBe(500);
    expect(backoffDelay(3, 500)).toBe(4000);
  });
});

describe("fetchWithRetry", () => {
  it("429 dan keyin Retry-After kutib qayta uradi", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "Retry-After": "2" } }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const sleeps: number[] = [];
    const response = await fetchWithRetry("https://x.test", {}, { sleep: async (ms) => void sleeps.push(ms) });
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]);
  });

  it("Retry-After maxDelayMs dan katta bo'lsa — kutmasdan 429 qaytaradi", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("", { status: 429, headers: { "Retry-After": "120" } }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await fetchWithRetry("https://x.test", {}, { maxDelayMs: 5_000, sleep: async () => undefined });
    expect(response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("5xx da urinishlar soni maxRetries bilan cheklanadi", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await fetchWithRetry("https://x.test", {}, { maxRetries: 2, sleep: async () => undefined });
    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("4xx (429 dan tashqari) qayta urinmaydi", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await fetchWithRetry("https://x.test", {}, { sleep: async () => undefined });
    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("tarmoq xatosida faqat ruxsat berilganda qayta uradi", async () => {
    const failing = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network"));
    vi.stubGlobal("fetch", failing);
    await expect(fetchWithRetry("https://x.test", {}, { sleep: async () => undefined })).rejects.toThrow("network");
    expect(failing).toHaveBeenCalledTimes(1);

    const flaky = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("network"))
      .mockResolvedValueOnce(new Response("ok"));
    vi.stubGlobal("fetch", flaky);
    const response = await fetchWithRetry(
      "https://x.test",
      {},
      { retryOnNetworkError: true, sleep: async () => undefined },
    );
    expect(response.status).toBe(200);
  });
});

describe("withTelegramRetry", () => {
  const rateLimited: TelegramResult = { ok: false, error_code: 429, parameters: { retry_after: 3 } };

  it("429 retry_after ni hurmat qiladi", async () => {
    const call = vi.fn<() => Promise<TelegramResult>>().mockResolvedValueOnce(rateLimited).mockResolvedValueOnce({ ok: true });
    const sleeps: number[] = [];
    const result = await withTelegramRetry(call, { sleep: async (ms) => void sleeps.push(ms) });
    expect(result.ok).toBe(true);
    expect(sleeps).toEqual([3000]);
  });

  it("retry_after juda katta bo'lsa — darhol qaytaradi", async () => {
    const call = vi
      .fn<() => Promise<TelegramResult>>()
      .mockResolvedValue({ ok: false, error_code: 429, parameters: { retry_after: 600 } });
    const result = await withTelegramRetry(call, { maxRetryAfterSec: 20, sleep: async () => undefined });
    expect(result.ok).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("400 xatoni qayta urinmaydi, 5xx ni maxRetries gacha uradi", async () => {
    const bad = vi.fn<() => Promise<TelegramResult>>().mockResolvedValue({ ok: false, error_code: 400 });
    await withTelegramRetry(bad, { sleep: async () => undefined });
    expect(bad).toHaveBeenCalledTimes(1);

    const down = vi.fn<() => Promise<TelegramResult>>().mockResolvedValue({ ok: false, error_code: 502 });
    await withTelegramRetry(down, { maxRetries: 2, sleep: async () => undefined });
    expect(down).toHaveBeenCalledTimes(3);
  });
});
