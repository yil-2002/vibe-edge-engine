import { pathToFileURL } from "node:url";
import { fetchWithRetry } from "../../src/shared/http";
import { computeRadarScore, ingestPayloadSchema, type IngestItemInput } from "../../src/shared/radar";
import { ALL_ADAPTERS, dedupeItems, type RadarEnv, type RawRadarItem } from "./adapters";
import { aiConfigFromEnv, enrichItem, heuristicEnrichment, toIngestItem } from "./enrich";

const INGEST_CHUNK = 20;
const AI_CONCURRENCY = 3;

/**
 * WORKER_URL secretini normallashtiradi: bo'shliq/qo'shtirnoqni olib tashlaydi,
 * sxema bo'lmasa `https://` qo'shadi, oxirgi `/` larni kesadi va URL to'g'riligini tekshiradi.
 */
export function normalizeWorkerUrl(raw: string | undefined): string {
  let value = (raw ?? "").trim().replace(/^['"]+|['"]+$/g, "").trim();
  if (!value) throw new Error("WORKER_URL bo'sh");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value.replace(/^\/+/, "")}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("WORKER_URL noto'g'ri URL (masalan: https://vibe-edge.<subdomain>.workers.dev)");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`WORKER_URL protokoli qo'llab-quvvatlanmaydi: ${url.protocol}`);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function log(message: string): void {
  console.log(`[radar] ${message}`);
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index];
      if (item !== undefined) results[index] = await fn(item);
    }
  });
  await Promise.all(workers);
  return results;
}

async function collectAll(env: RadarEnv): Promise<RawRadarItem[]> {
  const enabled = ALL_ADAPTERS.filter((a) => a.enabled(env));
  if (enabled.length === 0) throw new Error("Hech bir adapter yoqilmagan (GITHUB_TOKEN / YOUTUBE_API_KEY / RADAR_WEB_URLS / APIFY_*)");
  log(`Adapterlar: ${enabled.map((a) => a.name).join(", ")}`);

  const settled = await Promise.allSettled(enabled.map((a) => a.collect(env)));
  const items: RawRadarItem[] = [];
  settled.forEach((result, i) => {
    const name = enabled[i]?.name ?? "?";
    if (result.status === "fulfilled") {
      log(`${name}: ${result.value.length} ta`);
      items.push(...result.value);
    } else {
      console.error(`[radar] ${name} xato:`, result.reason instanceof Error ? result.reason.message : result.reason);
    }
  });
  if (items.length === 0 && settled.every((r) => r.status === "rejected")) {
    throw new Error("Barcha adapterlar xato bilan tugadi");
  }
  return items;
}

async function sendToWorker(env: RadarEnv, items: IngestItemInput[]): Promise<number> {
  const workerUrl = normalizeWorkerUrl(env.WORKER_URL);
  let failures = 0;
  for (let i = 0; i < items.length; i += INGEST_CHUNK) {
    const chunk = items.slice(i, i + INGEST_CHUNK);
    // Workerga yuborishdan oldin xuddi shu sxema bilan tekshiramiz — 400 olmaslik uchun.
    const check = ingestPayloadSchema.safeParse({ items: chunk });
    if (!check.success) {
      console.error(`[radar] chunk ${i / INGEST_CHUNK} sxemadan o'tmadi:`, check.error.issues.slice(0, 5));
      failures++;
      continue;
    }
    const response = await fetchWithRetry(
      `${workerUrl}/api/ingest`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env.INTERNAL_API_SECRET ?? ""}`, "Content-Type": "application/json" },
        body: JSON.stringify({ items: chunk }),
      },
      { maxRetries: 3, maxDelayMs: 60_000, baseDelayMs: 2_000 },
    );
    const text = await response.text();
    if (!response.ok) {
      console.error(`[radar] ingest HTTP ${response.status}: ${text.slice(0, 300)}`);
      failures++;
    } else {
      log(`ingest: ${text.slice(0, 200)}`);
    }
  }
  return failures;
}

/** Eski radar elementlarini tozalaydi. Xato bo'lsa faqat log (run muvaffaqiyatsiz bo'lmaydi). */
async function pruneOld(env: RadarEnv): Promise<void> {
  const raw = (env.RADAR_PRUNE_DAYS ?? "").trim().toLowerCase();
  if (raw === "0" || raw === "off") return;
  const days = Math.min(365, Math.max(7, Math.floor(Number(raw)) || 30));
  try {
    const workerUrl = normalizeWorkerUrl(env.WORKER_URL);
    const response = await fetchWithRetry(
      `${workerUrl}/api/prune`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env.INTERNAL_API_SECRET ?? ""}`, "Content-Type": "application/json" },
        body: JSON.stringify({ older_than_days: days }),
      },
      { maxRetries: 2, maxDelayMs: 30_000, baseDelayMs: 2_000 },
    );
    const text = await response.text();
    if (response.ok) log(`prune (${days} kun): ${text.slice(0, 200)}`);
    else console.error(`[radar] prune HTTP ${response.status}: ${text.slice(0, 300)}`);
  } catch (error) {
    console.error("[radar] prune xatosi:", error instanceof Error ? error.message : error);
  }
}

export async function main(env: RadarEnv): Promise<void> {
  const dryRun = env.DRY_RUN === "1" || env.DRY_RUN === "true";
  if (!dryRun && (!env.WORKER_URL || !env.INTERNAL_API_SECRET)) {
    throw new Error("WORKER_URL va INTERNAL_API_SECRET majburiy (yoki DRY_RUN=1)");
  }
  // URL xatosini skanerlashdan oldin aniqlaymiz — 10s+ ish behuda ketmasin.
  if (!dryRun) normalizeWorkerUrl(env.WORKER_URL);

  const maxItems = Math.max(1, Number(env.RADAR_MAX_ITEMS ?? "40") || 40);
  const raw = dedupeItems(await collectAll(env));
  const top = raw
    .sort((a, b) => computeRadarScore(b.starsCurrent, b.starsVelocity24h) - computeRadarScore(a.starsCurrent, a.starsVelocity24h))
    .slice(0, maxItems);
  log(`Jami ${raw.length} ta noyob, tahlilga ${top.length} ta`);

  const ai = aiConfigFromEnv(env);
  if (!ai) log("AI sozlanmagan — heuristik tahlil ishlatiladi");

  const ingestItems = await mapWithConcurrency(top, AI_CONCURRENCY, async (item) => {
    try {
      return toIngestItem(item, await enrichItem(item, ai));
    } catch (error) {
      console.error(`[radar] AI tahlil xatosi (${item.url}):`, error instanceof Error ? error.message : error);
      return toIngestItem(item, heuristicEnrichment(item));
    }
  });

  if (dryRun) {
    console.log(JSON.stringify(ingestItems, null, 2));
    return;
  }
  const failures = await sendToWorker(env, ingestItems);
  if (failures > 0) throw new Error(`${failures} ta ingest bo'lagi muvaffaqiyatsiz`);
  await pruneOld(env);
  log("Tayyor ✅");
}

const isEntry = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main(process.env).catch((error: unknown) => {
    console.error("[radar] FATAL:", error instanceof Error ? error.stack ?? error.message : error);
    process.exitCode = 1;
  });
}
