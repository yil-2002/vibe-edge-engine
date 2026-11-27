import { fetchWithRetry } from "../shared/http";
import type { Env } from "../types";

export interface PublishOptions {
  /** To'liq manzil, masalan `https://x.workers.dev/api/flush-album`. */
  url: string;
  body: unknown;
  delaySeconds?: number;
  deduplicationId?: string;
  retries?: number;
}

const QSTASH_BASE = "https://qstash.upstash.io";

export async function publishToQstash(env: Env, options: PublishOptions): Promise<string> {
  if (!env.QSTASH_TOKEN) throw new Error("QSTASH_TOKEN sozlanmagan");

  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.QSTASH_TOKEN}`,
    "Content-Type": "application/json",
    "Upstash-Retries": String(options.retries ?? 2),
  };
  if (options.delaySeconds && options.delaySeconds > 0) headers["Upstash-Delay"] = `${options.delaySeconds}s`;
  if (options.deduplicationId) headers["Upstash-Deduplication-Id"] = options.deduplicationId;

  const response = await fetchWithRetry(
    `${QSTASH_BASE}/v2/publish/${options.url}`,
    { method: "POST", headers, body: JSON.stringify(options.body) },
    { maxRetries: 2, maxDelayMs: 5_000 },
  );
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`QStash publish ${response.status}: ${text.slice(0, 300)}`);
  }
  try {
    const parsed = JSON.parse(text) as { messageId?: unknown };
    return typeof parsed.messageId === "string" ? parsed.messageId : "";
  } catch {
    return "";
  }
}
