import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatR2Usage,
  R2_LIMIT_ALERT,
  R2_LIMIT_KEY,
  R2_MAX_BYTES,
  R2_USED_KEY,
  safeR2Delete,
  safeR2Put,
} from "../src/services/storage";
import type { Env } from "../src/types";

function makeEnv(initialUsed: number) {
  const kv = new Map<string, string>([[R2_USED_KEY, String(initialUsed)]]);
  const r2 = new Map<string, number>();
  const meta = new Map<string, Record<string, string> | undefined>();
  const put = vi.fn(async (key: string, value: string | ArrayBuffer, options?: R2PutOptions) => {
    const size = typeof value === "string" ? new TextEncoder().encode(value).byteLength : value.byteLength;
    r2.set(key, size);
    meta.set(key, options?.customMetadata);
    return { key, size } as unknown as R2Object;
  });
  const env = {
    BOT_TOKEN: "t",
    LOG_CHAT_ID: "-100",
    ALBUM_KV: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
    },
    STORAGE: {
      put,
      head: async (k: string) =>
        r2.has(k) ? ({ size: r2.get(k), customMetadata: meta.get(k) } as unknown as R2Object) : null,
      delete: async (k: string) => void r2.delete(k),
    },
  } as unknown as Env;
  return { env, kv, r2, put };
}

afterEach(() => vi.unstubAllGlobals());

describe("R2 9.9 GB limit himoyasi", () => {
  it("limit ostida yozadi va hajmni hisoblaydi, o'chirishda ayiradi", async () => {
    const { env, kv } = makeEnv(1000);
    expect(await safeR2Put(env, "a", "hello")).not.toBeNull();
    expect(kv.get(R2_USED_KEY)).toBe("1005");
    // Ustidan yozish ikki marta hisoblanmaydi.
    await safeR2Put(env, "a", "hi");
    expect(kv.get(R2_USED_KEY)).toBe("1002");
    await safeR2Delete(env, "a");
    expect(kv.get(R2_USED_KEY)).toBe("1000");
  });

  it("limitga yetganda yozishni to'xtatadi va LOG_CHAT_ID ga bir marta xabar yuboradi", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal("fetch", fetchMock);
    const { env, kv, put } = makeEnv(R2_MAX_BYTES - 10);

    expect(await safeR2Put(env, "big", new ArrayBuffer(10))).toBeNull();
    expect(put).not.toHaveBeenCalled();
    expect(kv.get(R2_LIMIT_KEY)).toBe("1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/sendMessage");
    expect(JSON.parse(String(init.body))).toEqual({ chat_id: "-100", text: R2_LIMIT_ALERT });

    // Keyingi urinishlar (hatto kichik fayl ham) yozilmaydi va xabar takrorlanmaydi.
    expect(await safeR2Put(env, "tiny", "x")).toBeNull();
    expect(put).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("formatR2Usage", () => {
    expect(formatR2Usage(12_345_678)).toBe("12.3 MB / 9.9 GB");
  });
});

describe("safeR2Put sha256 skip", () => {
  it("bir xil sha256 bo'lsa yozmaydi, boshqa bo'lsa yozadi", async () => {
    const { env, kv, put } = makeEnv(0);
    await safeR2Put(env, "k", "hello", { customMetadata: { sha256: "aaa" } });
    expect(put).toHaveBeenCalledTimes(1);
    expect(kv.get(R2_USED_KEY)).toBe("5");

    const same = await safeR2Put(env, "k", "hello", { customMetadata: { sha256: "aaa" } });
    expect(same).not.toBeNull();
    expect(put).toHaveBeenCalledTimes(1);
    expect(kv.get(R2_USED_KEY)).toBe("5");

    await safeR2Put(env, "k", "hello!", { customMetadata: { sha256: "bbb" } });
    expect(put).toHaveBeenCalledTimes(2);
    expect(kv.get(R2_USED_KEY)).toBe("6");
  });
});
