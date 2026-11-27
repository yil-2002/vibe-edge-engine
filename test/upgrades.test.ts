import type { Api } from "grammy";
import type { Message } from "grammy/types";
import { beforeEach, describe, expect, it } from "vitest";
import { routes as routesTable, type Route } from "../src/db/schema";
import { markUpdateSeen } from "../src/lib/dedup";
import {
  ADMIN_GLOBAL_FAIL_KEY,
  ADMIN_GLOBAL_MAX_FAILS,
  ADMIN_SESSION_TTL_SEC,
  adminAuthKey,
  adminFailKey,
  attemptAdminAuth,
  isAdminAuthorized,
  parseAdminIds,
} from "../src/services/admin-auth";
import { handleIncomingMessage, invalidateRoutesCache, loadActiveRoutes } from "../src/services/forwarder";
import type { AppDeps } from "../src/types";

function makeKv() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number | undefined>();
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string, opts?: { expirationTtl?: number }) => {
      store.set(k, v);
      ttls.set(k, opts?.expirationTtl);
    },
    delete: async (k: string) => {
      store.delete(k);
      ttls.delete(k);
    },
  };
  return { kv: kv as unknown as KVNamespace, store, ttls };
}

const route: Route = {
  id: 7,
  sourceChatId: "-1001",
  targetChatId: "-1002",
  mode: "copy",
  isActive: true,
  removeLinks: false,
  customFooter: null,
  createdAt: new Date(0),
};

/** `db.select().from(t).where()` zanjiri; routes so'rovlari soni hisoblanadi. */
function makeDeps(routes: Route[], kv: KVNamespace = makeKv().kv) {
  const counter = { routeQueries: 0 };
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => {
          if (table === routesTable) {
            counter.routeQueries++;
            return routes;
          }
          return [];
        },
      }),
    }),
  };
  const deps = { env: { ALBUM_KV: kv }, db, waitUntil: () => undefined, origin: "https://w.example.dev" } as unknown as AppDeps;
  return { deps, counter };
}

describe("admin hardening", () => {
  it("sessiya 7 kunlik TTL bilan yoziladi", async () => {
    const { kv, ttls } = makeKv();
    expect(await attemptAdminAuth(kv, 1, "pw", "pw")).toEqual({ status: "ok" });
    expect(ttls.get(adminAuthKey(1))).toBe(ADMIN_SESSION_TTL_SEC);
  });

  it("parseAdminIds: bo'sh/yaroqsiz qiymat — cheklov yo'q", () => {
    expect(parseAdminIds(undefined)).toBeNull();
    expect(parseAdminIds(" , abc ")).toBeNull();
    expect([...(parseAdminIds("1, 22 333") ?? [])]).toEqual([1, 22, 333]);
  });

  it("allowlist dan tashqari akkaunt — forbidden, hisoblagichlarga tegmaydi", async () => {
    const { kv, store } = makeKv();
    expect(await attemptAdminAuth(kv, 5, "pw", "pw", "1,2")).toEqual({ status: "forbidden" });
    expect(store.size).toBe(0);
  });

  it("allowlist dagi akkaunt kira oladi", async () => {
    const { kv } = makeKv();
    expect(await attemptAdminAuth(kv, 2, "pw", "pw", "1,2")).toEqual({ status: "ok" });
    expect(await isAdminAuthorized(kv, 2, "1,2")).toBe(true);
  });

  it("allowlist qo'yilgach eski sessiya ham rad etiladi", async () => {
    const { kv, store } = makeKv();
    store.set(adminAuthKey(9), "1");
    expect(await isAdminAuthorized(kv, 9)).toBe(true);
    expect(await isAdminAuthorized(kv, 9, "1")).toBe(false);
  });

  it("umumiy chegara: ko'p akkauntli brute-force bloklanadi, to'g'ri parol ham", async () => {
    const { kv, store } = makeKv();
    for (let i = 0; i < ADMIN_GLOBAL_MAX_FAILS - 1; i++) {
      expect((await attemptAdminAuth(kv, 1000 + i, "bad", "pw")).status).toBe("wrong");
    }
    expect(await attemptAdminAuth(kv, 5000, "bad", "pw")).toEqual({ status: "locked" });
    expect(store.get(ADMIN_GLOBAL_FAIL_KEY)?.split(":")[0]).toBe(String(ADMIN_GLOBAL_MAX_FAILS));
    expect(await attemptAdminAuth(kv, 6000, "pw", "pw")).toEqual({ status: "locked" });
  });

  it("umumiy blok qat'iy oyna: keyingi xatolar muddatni uzaytirmaydi", async () => {
    const { kv, store } = makeKv();
    await attemptAdminAuth(kv, 1, "bad", "pw");
    const firstExpiry = store.get(ADMIN_GLOBAL_FAIL_KEY)?.split(":")[1];
    await attemptAdminAuth(kv, 2, "bad", "pw");
    const [count, expiry] = store.get(ADMIN_GLOBAL_FAIL_KEY)?.split(":") ?? [];
    expect(count).toBe("2");
    expect(expiry).toBe(firstExpiry);
  });

  it("oynasi tugagan umumiy hisoblagich noldan boshlanadi", async () => {
    const { kv, store } = makeKv();
    store.set(ADMIN_GLOBAL_FAIL_KEY, `${ADMIN_GLOBAL_MAX_FAILS}:1`);
    expect(await attemptAdminAuth(kv, 1, "pw", "pw")).toEqual({ status: "ok" });
  });

  it("muvaffaqiyatli kirish faqat foydalanuvchi hisoblagichini tozalaydi", async () => {
    const { kv, store } = makeKv();
    await attemptAdminAuth(kv, 1, "bad", "pw");
    await attemptAdminAuth(kv, 1, "pw", "pw");
    expect(store.has(adminFailKey(1))).toBe(false);
    expect(store.get(ADMIN_GLOBAL_FAIL_KEY)?.split(":")[0]).toBe("1");
  });
});

describe("webhook update dedup", () => {
  it("bir xil update_id ikkinchi marta rad etiladi", () => {
    expect(markUpdateSeen(900_001)).toBe(true);
    expect(markUpdateSeen(900_001)).toBe(false);
    expect(markUpdateSeen(900_002)).toBe(true);
  });

  it("1000 dan oshganda eng eskisi unutiladi", () => {
    markUpdateSeen(800_000);
    for (let i = 1; i <= 1000; i++) markUpdateSeen(800_000 + i);
    expect(markUpdateSeen(800_000)).toBe(true);
  });
});

describe("routes cache", () => {
  beforeEach(() => invalidateRoutesCache());

  it("TTL ichida D1 ga qayta bormaydi, bo'sh natija ham keshlanadi", async () => {
    const { deps, counter } = makeDeps([]);
    await loadActiveRoutes(deps, "-1", 1_000);
    await loadActiveRoutes(deps, "-1", 20_000);
    expect(counter.routeQueries).toBe(1);
    await loadActiveRoutes(deps, "-1", 31_001);
    expect(counter.routeQueries).toBe(2);
  });

  it("invalidateRoutesCache dan keyin qayta o'qiydi", async () => {
    const { deps, counter } = makeDeps([route]);
    await loadActiveRoutes(deps, "-1001");
    invalidateRoutesCache();
    await loadActiveRoutes(deps, "-1001");
    expect(counter.routeQueries).toBe(2);
  });
});

describe("forward idempotency", () => {
  beforeEach(() => invalidateRoutesCache());

  const message = { message_id: 55, chat: { id: -1001, type: "channel", title: "c" }, date: 0, text: "salom" } as Message;

  function makeApi() {
    const copies: unknown[] = [];
    const api = {
      copyMessage: async (...args: unknown[]) => {
        copies.push(args);
        return { message_id: 100 + copies.length };
      },
    } as unknown as Api;
    return { api, copies };
  }

  it("qayta kelgan xabar ikkinchi marta yuborilmaydi", async () => {
    const { kv, store } = makeKv();
    const { deps } = makeDeps([route], kv);
    const { api, copies } = makeApi();
    await handleIncomingMessage(deps, api, message);
    await handleIncomingMessage(deps, api, message);
    expect(copies).toHaveLength(1);
    // Dedup uchun alohida kalit yo'q — mavjud `map:` kaliti ishlatiladi (KV write tejaladi).
    expect([...store.keys()]).toEqual(["map:-1001:55:7"]);
  });

  it("KV ishlamasa ham forward davom etadi", async () => {
    const broken = {
      get: async () => {
        throw new Error("KV down");
      },
      put: async () => undefined,
    } as unknown as KVNamespace;
    const { deps } = makeDeps([route], broken);
    const { api, copies } = makeApi();
    await handleIncomingMessage(deps, api, message);
    expect(copies).toHaveLength(1);
  });
});

describe("admin forbidden javobi", () => {
  it("allowlist dan tashqari foydalanuvchi /auth ga aniq rad javobini oladi", async () => {
    const { Bot } = await import("grammy");
    const { AUTH_FORBIDDEN, registerAdminHandlers } = await import("../src/bot/admin");
    const { kv, store } = makeKv();
    const bot = new Bot("123:test", {
      botInfo: { id: 1, is_bot: true, first_name: "b", username: "b_bot" } as never,
    });
    const replies: string[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === "sendMessage") replies.push(String((payload as { text: string }).text));
      return { ok: true, result: true } as never;
    });
    const deps = {
      env: { ALBUM_KV: kv, ADMIN_PASSWORD: "pw", ADMIN_USER_IDS: "1" },
      db: {},
      waitUntil: () => undefined,
      origin: "https://w.example.dev",
    } as unknown as AppDeps;
    registerAdminHandlers(bot, deps);
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        date: 0,
        chat: { id: 42, type: "private", first_name: "u" },
        from: { id: 42, is_bot: false, first_name: "u" },
        text: "/auth pw",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    });
    expect(replies).toEqual([AUTH_FORBIDDEN]);
    expect(store.has(adminAuthKey(42))).toBe(false);
  });
});
