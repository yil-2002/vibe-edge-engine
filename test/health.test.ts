import { describe, expect, it } from "vitest";
import { runHealthChecks } from "../src/services/health";
import type { Env } from "../src/types";

function makeEnv(overrides: Record<string, () => Promise<unknown>> = {}) {
  const ok = async () => null;
  return {
    DB: { prepare: () => ({ first: overrides.d1 ?? ok }) },
    ALBUM_KV: { get: overrides.kv ?? ok },
    STORAGE: { head: overrides.r2 ?? ok },
    VECTOR_INDEX: { describe: overrides.vectorize ?? ok },
  } as unknown as Env;
}

describe("runHealthChecks", () => {
  it("hammasi ok bo'lsa ok: true", async () => {
    const report = await runHealthChecks(makeEnv());
    expect(report.ok).toBe(true);
    expect(Object.values(report.checks).every((c) => c.ok)).toBe(true);
    expect(Number.isNaN(Date.parse(report.at))).toBe(false);
  });

  it("xato bergan tekshiruv ok: false va redact qilingan xato", async () => {
    const report = await runHealthChecks(
      makeEnv({ d1: async () => Promise.reject(new Error("fail https://x.example/secret 1234567")) }),
    );
    expect(report.ok).toBe(false);
    expect(report.checks.d1.ok).toBe(false);
    expect(report.checks.d1.error).toBe("fail <url> <id>");
    expect(report.checks.kv.ok).toBe(true);
  });

  it("osilib qolgan tekshiruv timeout bilan tugaydi", async () => {
    const report = await runHealthChecks(makeEnv({ r2: () => new Promise(() => undefined) }), 20);
    expect(report.ok).toBe(false);
    expect(report.checks.r2.ok).toBe(false);
    expect(report.checks.r2.error).toContain("timeout");
  });
});
