import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fnv1a32Hex, reportError, resetThrottleForTests } from "../src/services/logger";
import type { Env } from "../src/types";

function makeEnv(kv: Partial<KVNamespace>): Env {
  return { BOT_TOKEN: "t", LOG_CHAT_ID: "-100", ALBUM_KV: kv as KVNamespace } as Partial<Env> as Env;
}

beforeEach(() => {
  resetThrottleForTests();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("logger KV throttle", () => {
  it("fnv1a32Hex barqaror 8 belgili hex", () => {
    expect(fnv1a32Hex("")).toBe("811c9dc5");
    expect(fnv1a32Hex("a|b")).toMatch(/^[0-9a-f]{8}$/);
  });

  it("boshqa izolyatsiyadan kelgan bir xil xato KV orqali bostiriladi", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const store = new Map<string, string>();
    const put = vi.fn(async (k: string, v: string) => void store.set(k, v));
    const env = makeEnv({ get: (async (k: string) => store.get(k) ?? null) as KVNamespace["get"], put: put as KVNamespace["put"] });

    await reportError(env, new Error("kv-throttle"), { where: "t" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(expect.stringMatching(/^logthrottle:[0-9a-f]{8}$/), "1", { expirationTtl: 600 });

    resetThrottleForTests(); // yangi izolyatsiya
    await reportError(env, new Error("kv-throttle"), { where: "t" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("KV xato bersa ham hisobot yuboriladi va throw qilmaydi", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const env = makeEnv({
      get: (async () => {
        throw new Error("kv down");
      }) as KVNamespace["get"],
    });
    await expect(reportError(env, new Error("kv-broken"), { where: "t" })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
