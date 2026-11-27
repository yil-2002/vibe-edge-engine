import { asc, inArray, lt, sql } from "drizzle-orm";
import { radarItems } from "../db/schema";
import { llmsKeyForUrl, type IngestItem, type IngestResult } from "../shared/radar";
import type { AppDeps, VectorMetadata } from "../types";
import { embedText } from "./ai";
import { reportError } from "./logger";
import { safeR2Delete, safeR2Put } from "./storage";
import { radarVectorId } from "./vault";

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function radarEmbeddingText(item: Pick<IngestItem, "title" | "summary" | "category">): string {
  return `${item.title}\n${item.summary}\nKategoriya: ${item.category}`;
}

/**
 * GitHub Actions radaridan kelgan tozalangan elementlar: R2 `llms.txt` → D1 upsert → Vectorize.
 * Og'ir tahlil skriptda bajarilgan; bu yerda faqat I/O.
 */
export async function ingestRadarItems(deps: AppDeps, items: IngestItem[]): Promise<IngestResult> {
  const now = new Date();

  const llmsKeys: (string | null)[] = [];
  // Ketma-ket: R2 hajm hisobi (KV read-modify-write) parallel yozuvlarda buzilmasin.
  for (const item of items) {
    const key = item.llms_txt ? await llmsKeyForUrl(item.url) : null;
    if (!key || !item.llms_txt) {
      llmsKeys.push(null);
      continue;
    }
    const stored = await safeR2Put(deps.env, key, item.llms_txt, {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
      customMetadata: { url: item.url, sha256: await sha256Hex(item.llms_txt) },
    });
    // Limit tufayli yozilmasa — D1 da mavjud bo'lmagan kalitga havola qoldirmaymiz.
    llmsKeys.push(stored ? key : null);
  }

  const statements = items.map((item, i) =>
    deps.db
      .insert(radarItems)
      .values({
        url: item.url,
        sourceType: item.source_type,
        title: item.title,
        summary: item.summary,
        starsCurrent: item.stars_current,
        starsVelocity24h: item.stars_velocity_24h,
        category: item.category,
        mcpInstallCmd: item.mcp_install_cmd,
        llmsR2Key: llmsKeys[i] ?? null,
        score: item.score,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: radarItems.url,
        set: {
          sourceType: sql`excluded.source_type`,
          title: sql`excluded.title`,
          summary: sql`excluded.summary`,
          starsCurrent: sql`excluded.stars_current`,
          starsVelocity24h: sql`excluded.stars_velocity_24h`,
          category: sql`excluded.category`,
          // Yangi skan buyruq/hujjat topmasa — eskisini saqlab qolamiz.
          mcpInstallCmd: sql`coalesce(excluded.mcp_install_cmd, ${radarItems.mcpInstallCmd})`,
          llmsR2Key: sql`coalesce(excluded.llms_r2_key, ${radarItems.llmsR2Key})`,
          score: sql`excluded.score`,
          updatedAt: sql`excluded.updated_at`,
        },
      })
      .returning({ id: radarItems.id, url: radarItems.url, category: radarItems.category }),
  );

  const [first, ...rest] = statements;
  if (!first) return { upserted: 0, indexed: 0, llmsStored: 0 };
  const results = await deps.db.batch([first, ...rest]);
  const rows = results.flat();

  let indexed = 0;
  try {
    const byUrl = new Map(items.map((item) => [item.url, item]));
    const indexable = rows.filter((row) => byUrl.has(row.url));
    const vectors = await embedText(
      deps.env,
      indexable.map((row) => {
        const item = byUrl.get(row.url);
        return item ? radarEmbeddingText(item) : row.url;
      }),
    );
    const upserts = indexable.map((row, i) => {
      const metadata: VectorMetadata = { kind: "radar", category: row.category };
      return { id: radarVectorId(row.id), values: vectors[i] ?? [], metadata };
    });
    if (upserts.length > 0) {
      await deps.env.VECTOR_INDEX.upsert(upserts);
      indexed = upserts.length;
    }
  } catch (error) {
    // D1 va R2 ga yozildi; vektor keyingi skanda qayta indekslanadi.
    deps.waitUntil(reportError(deps.env, error, { where: "ingest.vectorize", extra: { count: rows.length } }));
  }

  return { upserted: rows.length, indexed, llmsStored: llmsKeys.filter(Boolean).length };
}

export interface PruneResult {
  pruned: number;
  vectorsDeleted: number;
  llmsDeleted: number;
}

/** Eski (yangilanmagan) radar elementlarini D1, Vectorize va R2 dan o'chiradi. */
export async function pruneRadarItems(
  deps: AppDeps,
  options: { olderThanDays: number; limit: number },
): Promise<PruneResult> {
  const cutoff = new Date(Date.now() - options.olderThanDays * 24 * 60 * 60 * 1000);
  const rows = await deps.db
    .select({ id: radarItems.id, llmsR2Key: radarItems.llmsR2Key })
    .from(radarItems)
    .where(lt(radarItems.updatedAt, cutoff))
    .orderBy(asc(radarItems.updatedAt))
    .limit(options.limit);
  if (rows.length === 0) return { pruned: 0, vectorsDeleted: 0, llmsDeleted: 0 };

  const ids = rows.map((row) => row.id);
  let vectorsDeleted = 0;
  try {
    await deps.env.VECTOR_INDEX.deleteByIds(ids.map(radarVectorId));
    vectorsDeleted = ids.length;
  } catch (error) {
    deps.waitUntil(reportError(deps.env, error, { where: "prune.vectorize", extra: { count: ids.length } }));
  }

  let llmsDeleted = 0;
  // Ketma-ket: R2 hajm hisobi (KV read-modify-write) poygasiz bo'lishi uchun.
  for (const row of rows) {
    if (!row.llmsR2Key) continue;
    try {
      await safeR2Delete(deps.env, row.llmsR2Key);
      llmsDeleted++;
    } catch (error) {
      deps.waitUntil(reportError(deps.env, error, { where: "prune.r2" }));
    }
  }

  await deps.db.delete(radarItems).where(inArray(radarItems.id, ids));
  return { pruned: ids.length, vectorsDeleted, llmsDeleted };
}
