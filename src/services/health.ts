import type { Env } from "../types";
import { describeError, redact } from "./logger";

export interface CheckResult {
  ok: boolean;
  ms: number;
  error?: string;
}

export interface HealthReport {
  ok: boolean;
  checks: Record<"d1" | "kv" | "r2" | "vectorize", CheckResult>;
  at: string;
}

export const HEALTH_TIMEOUT_MS = 3_000;

async function timed(probe: () => Promise<unknown>, timeoutMs: number): Promise<CheckResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout ${timeoutMs}ms`)), timeoutMs);
    });
    await Promise.race([probe(), timeout]);
    return { ok: true, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: redact(describeError(error).message, 120) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Barcha bog'liqliklarni parallel (har biri 3s timeout bilan) tekshiradi. Faqat I/O. */
export async function runHealthChecks(
  env: Pick<Env, "DB" | "ALBUM_KV" | "STORAGE" | "VECTOR_INDEX">,
  timeoutMs: number = HEALTH_TIMEOUT_MS,
): Promise<HealthReport> {
  const [d1, kv, r2, vectorize] = await Promise.all([
    timed(() => env.DB.prepare("select 1").first(), timeoutMs),
    timed(() => env.ALBUM_KV.get("health:probe"), timeoutMs),
    timed(() => env.STORAGE.head("health:probe"), timeoutMs),
    timed(() => env.VECTOR_INDEX.describe(), timeoutMs),
  ]);
  const checks = { d1, kv, r2, vectorize };
  return { ok: Object.values(checks).every((c) => c.ok), checks, at: new Date().toISOString() };
}
