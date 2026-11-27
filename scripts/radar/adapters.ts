import { fetchWithRetry } from "../../src/shared/http";
import type { RadarCategory, RadarSourceType } from "../../src/shared/radar";

/**
 * Radar manbalari. Har bir adapter faqat rasmiy API yoki foydalanuvchi sozlagan endpoint bilan ishlaydi
 * va ENV orqali yoqiladi. Bu fayl `process` ishlatmaydi — ENV obyekt sifatida uzatiladi (testlanadi).
 */

export type RadarEnv = Readonly<Record<string, string | undefined>>;

export interface RawRadarItem {
  url: string;
  sourceType: RadarSourceType;
  title: string;
  description: string;
  /** README / transkript / sahifa matni — AI tahlili uchun. */
  content: string;
  starsCurrent: number;
  starsVelocity24h: number;
  topics: string[];
}

export interface RadarAdapter {
  name: string;
  enabled(env: RadarEnv): boolean;
  collect(env: RadarEnv): Promise<RawRadarItem[]>;
}

const MAX_CONTENT_CHARS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function splitList(value: string | undefined, fallback: string[]): string[] {
  const items = (value ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : fallback;
}

async function readJson<T>(response: Response, label: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label}: JSON emas — ${text.slice(0, 200)}`);
  }
}

/* ------------------------------------------------------------------ */
/* Sof yordamchilar                                                     */
/* ------------------------------------------------------------------ */

export function normalizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.hash = "";
    for (const param of [...url.searchParams.keys()]) {
      if (/^utm_|^ref$|^si$/i.test(param)) url.searchParams.delete(param);
    }
    url.hostname = url.hostname.toLowerCase();
    const normalized = url.toString();
    return normalized.endsWith("/") && url.pathname !== "/" ? normalized.slice(0, -1) : normalized;
  } catch {
    return raw.trim();
  }
}

/** URL bo'yicha dublikatlarni birlashtiradi: eng katta yulduz/velocity va eng uzun kontent saqlanadi. */
export function dedupeItems(items: readonly RawRadarItem[]): RawRadarItem[] {
  const map = new Map<string, RawRadarItem>();
  for (const item of items) {
    const key = normalizeUrl(item.url);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...item, url: key });
      continue;
    }
    map.set(key, {
      ...existing,
      starsCurrent: Math.max(existing.starsCurrent, item.starsCurrent),
      starsVelocity24h: Math.max(existing.starsVelocity24h, item.starsVelocity24h),
      content: item.content.length > existing.content.length ? item.content : existing.content,
      description: existing.description || item.description,
      topics: [...new Set([...existing.topics, ...item.topics])],
    });
  }
  return [...map.values()];
}

/** Oxirgi 24 soatdagi yulduzlar soni (GitHub `starredAt` vaqtlari bo'yicha). */
export function countRecentStars(starredAt: readonly string[], now: number = Date.now()): number {
  const since = now - DAY_MS;
  return starredAt.filter((ts) => {
    const time = Date.parse(ts);
    return !Number.isNaN(time) && time >= since;
  }).length;
}

/** README dagi tayyor `claude mcp add ...` buyrug'ini topadi (sanitizatsiya ingest/run da). */
export function extractMcpCommandFromReadme(readme: string): string | null {
  const match = /claude mcp add(?:-json)?[^\n`]*/i.exec(readme);
  if (!match) return null;
  return match[0].replace(/\s*\\\s*$/, "").trim() || null;
}

/** README dagi ENV kalitlari (`FOO_API_KEY=...`, `"FOO_TOKEN":`). */
export function extractEnvKeys(text: string): string[] {
  const keys = new Set<string>();
  const pattern = /\b([A-Z][A-Z0-9]*_(?:[A-Z0-9]+_)*(?:KEY|TOKEN|SECRET|ID|URL|PASSWORD))\b\s*["']?\s*[:=]/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1]) keys.add(match[1]);
    if (keys.size >= 15) break;
  }
  return [...keys];
}

export function guessCategory(item: Pick<RawRadarItem, "title" | "description" | "topics" | "content">): RadarCategory {
  const haystack = `${item.title} ${item.description} ${item.topics.join(" ")}`.toLowerCase();
  if (/\bmcp\b|model[- ]context[- ]protocol|mcp-server/.test(haystack) || /claude mcp add/i.test(item.content)) {
    return "mcp";
  }
  if (/\bskills?\b|agent-skills|skill\.md/.test(haystack)) return "skill";
  if (/\bprompts?\b|system prompt|claude\.md/.test(haystack)) return "prompt";
  return "tool";
}

/* ------------------------------------------------------------------ */
/* GitHub (GraphQL)                                                     */
/* ------------------------------------------------------------------ */

const GITHUB_QUERY = `
query Radar($q: String!, $n: Int!) {
  search(query: $q, type: REPOSITORY, first: $n) {
    nodes {
      ... on Repository {
        url
        nameWithOwner
        description
        stargazerCount
        repositoryTopics(first: 10) { nodes { topic { name } } }
        readme: object(expression: "HEAD:README.md") { ... on Blob { text } }
        stargazers(first: 100, orderBy: { field: STARRED_AT, direction: DESC }) {
          edges { starredAt }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`;

interface GithubRepoNode {
  url?: string;
  nameWithOwner?: string;
  description?: string | null;
  stargazerCount?: number;
  repositoryTopics?: { nodes?: Array<{ topic?: { name?: string } } | null> };
  readme?: { text?: string | null } | null;
  stargazers?: {
    edges?: Array<{ starredAt?: string } | null>;
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
  };
}

interface GithubSearchResponse {
  data?: { search?: { nodes?: Array<GithubRepoNode | null> } };
  errors?: Array<{ message?: string }>;
}

const STARS_PAGE_SIZE = 100;

/** Birinchi sahifadagi barcha yulduzlar 24 soat ichida bo'lsa — velocity 100 da to'yingan, keyingi sahifa kerak. */
export function isStarPageSaturated(
  starredAt: readonly string[],
  now: number = Date.now(),
  pageSize: number = STARS_PAGE_SIZE,
): boolean {
  return starredAt.length >= pageSize && countRecentStars(starredAt, now) === starredAt.length;
}

const STARS_PAGE_QUERY = `
query Stars($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    stargazers(first: 100, after: $after, orderBy: { field: STARRED_AT, direction: DESC }) {
      edges { starredAt }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface StarsPageResponse {
  data?: {
    repository?: {
      stargazers?: {
        edges?: Array<{ starredAt?: string } | null>;
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      };
    } | null;
  };
  errors?: Array<{ message?: string }>;
}

/** To'yingan repo uchun keyingi sahifalarni (eng ko'pi bilan maxPages jami) 24 soatdan eski yulduz uchramaguncha o'qiydi. */
async function countStarsPaginated(token: string, node: GithubRepoNode, maxPages: number, now: number): Promise<number> {
  const first = (node.stargazers?.edges ?? []).flatMap((e) => (e?.starredAt ? [e.starredAt] : []));
  let total = countRecentStars(first, now);
  const [owner, name] = (node.nameWithOwner ?? "").split("/");
  let cursor = node.stargazers?.pageInfo?.endCursor ?? null;
  let hasNext = node.stargazers?.pageInfo?.hasNextPage === true;
  let saturated = isStarPageSaturated(first, now);
  if (!owner || !name) return total;

  for (let page = 1; page < maxPages && saturated && hasNext && cursor; page++) {
    const response = await fetchWithRetry(
      "https://api.github.com/graphql",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "vibe-edge-radar" },
        body: JSON.stringify({ query: STARS_PAGE_QUERY, variables: { owner, name, after: cursor } }),
      },
      { maxRetries: 3, maxDelayMs: 60_000, baseDelayMs: 2_000, retryOnNetworkError: true },
    );
    const payload = await readJson<StarsPageResponse>(response, `GitHub stars (${node.nameWithOwner})`);
    if (payload.errors?.length) break;
    const stargazers = payload.data?.repository?.stargazers;
    const times = (stargazers?.edges ?? []).flatMap((e) => (e?.starredAt ? [e.starredAt] : []));
    const recent = countRecentStars(times, now);
    total += recent;
    saturated = times.length > 0 && recent === times.length;
    hasNext = stargazers?.pageInfo?.hasNextPage === true;
    cursor = stargazers?.pageInfo?.endCursor ?? null;
  }
  return total;
}

export function mapGithubNode(node: GithubRepoNode, now: number = Date.now()): RawRadarItem | null {
  if (!node.url || !node.nameWithOwner) return null;
  const starredAt = (node.stargazers?.edges ?? []).flatMap((e) => (e?.starredAt ? [e.starredAt] : []));
  return {
    url: node.url,
    sourceType: "github",
    title: node.nameWithOwner,
    description: node.description ?? "",
    content: (node.readme?.text ?? "").slice(0, MAX_CONTENT_CHARS),
    starsCurrent: node.stargazerCount ?? 0,
    starsVelocity24h: countRecentStars(starredAt, now),
    topics: (node.repositoryTopics?.nodes ?? []).flatMap((n) => (n?.topic?.name ? [n.topic.name] : [])),
  };
}

export const githubAdapter: RadarAdapter = {
  name: "github",
  enabled: (env) => Boolean(env.GITHUB_TOKEN),
  async collect(env) {
    const topics = splitList(env.RADAR_GITHUB_TOPICS, ["mcp", "claude-code", "agent-skills"]);
    const perTopic = Math.min(Number(env.RADAR_GITHUB_PER_TOPIC ?? "25") || 25, 50);
    const since = new Date(Date.now() - 7 * DAY_MS).toISOString().slice(0, 10);
    const maxPages = Math.max(1, Math.floor(Number(env.RADAR_STARS_MAX_PAGES ?? "5")) || 5);
    const items: RawRadarItem[] = [];

    for (const topic of topics) {
      const response = await fetchWithRetry(
        "https://api.github.com/graphql",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN ?? ""}`,
            "Content-Type": "application/json",
            "User-Agent": "vibe-edge-radar",
          },
          body: JSON.stringify({
            query: GITHUB_QUERY,
            variables: { q: `topic:${topic} pushed:>${since} stars:>=5 sort:stars-desc`, n: perTopic },
          }),
        },
        { maxRetries: 4, maxDelayMs: 60_000, baseDelayMs: 2_000, retryOnNetworkError: true },
      );
      const payload = await readJson<GithubSearchResponse>(response, `GitHub GraphQL (${topic})`);
      if (payload.errors?.length) {
        throw new Error(`GitHub GraphQL: ${payload.errors.map((e) => e.message).join("; ")}`);
      }
      for (const node of payload.data?.search?.nodes ?? []) {
        const now = Date.now();
        const item = node ? mapGithubNode(node, now) : null;
        if (node && item && maxPages > 1 && isStarPageSaturated(
          (node.stargazers?.edges ?? []).flatMap((e) => (e?.starredAt ? [e.starredAt] : [])),
          now,
        )) {
          try {
            item.starsVelocity24h = await countStarsPaginated(env.GITHUB_TOKEN ?? "", node, maxPages, now);
          } catch (error) {
            console.error(`[radar] yulduz sahifalash xatosi (${node.nameWithOwner}):`, error instanceof Error ? error.message : error);
          }
        }
        if (item) items.push({ ...item, topics: [...new Set([...item.topics, topic])] });
      }
    }
    return items;
  },
};

/* ------------------------------------------------------------------ */
/* YouTube Data API v3                                                  */
/* ------------------------------------------------------------------ */

interface YoutubeSearchResponse {
  items?: Array<{ id?: { videoId?: string } }>;
}
interface YoutubeVideosResponse {
  items?: Array<{
    id?: string;
    snippet?: { title?: string; description?: string; tags?: string[] };
    statistics?: { likeCount?: string; viewCount?: string };
  }>;
}

export const youtubeAdapter: RadarAdapter = {
  name: "youtube",
  enabled: (env) => Boolean(env.YOUTUBE_API_KEY),
  async collect(env) {
    const key = env.YOUTUBE_API_KEY ?? "";
    const queries = splitList(env.RADAR_YOUTUBE_QUERIES, ["claude code mcp", "claude code skills"]);
    const publishedAfter = new Date(Date.now() - DAY_MS).toISOString();
    const ids = new Set<string>();

    for (const q of queries) {
      const url = new URL("https://www.googleapis.com/youtube/v3/search");
      url.search = new URLSearchParams({
        part: "id",
        type: "video",
        order: "viewCount",
        maxResults: "10",
        q,
        publishedAfter,
        key,
      }).toString();
      const data = await readJson<YoutubeSearchResponse>(
        await fetchWithRetry(url, {}, { retryOnNetworkError: true }),
        "YouTube search",
      );
      for (const item of data.items ?? []) if (item.id?.videoId) ids.add(item.id.videoId);
    }
    if (ids.size === 0) return [];

    const videosUrl = new URL("https://www.googleapis.com/youtube/v3/videos");
    videosUrl.search = new URLSearchParams({ part: "snippet,statistics", id: [...ids].slice(0, 50).join(","), key }).toString();
    const videos = await readJson<YoutubeVideosResponse>(
      await fetchWithRetry(videosUrl, {}, { retryOnNetworkError: true }),
      "YouTube videos",
    );

    return (videos.items ?? []).flatMap((video): RawRadarItem[] => {
      if (!video.id || !video.snippet?.title) return [];
      // Video oxirgi 24 soatda chiqqan — barcha like lar shu davrga tegishli.
      const likes = Number(video.statistics?.likeCount ?? "0") || 0;
      return [
        {
          url: `https://www.youtube.com/watch?v=${video.id}`,
          sourceType: "youtube",
          title: video.snippet.title,
          description: (video.snippet.description ?? "").slice(0, 1000),
          content: (video.snippet.description ?? "").slice(0, MAX_CONTENT_CHARS),
          starsCurrent: likes,
          starsVelocity24h: likes,
          topics: video.snippet.tags?.slice(0, 10) ?? [],
        },
      ];
    });
  },
};

/* ------------------------------------------------------------------ */
/* Jina Reader (foydalanuvchi bergan sahifalar)                         */
/* ------------------------------------------------------------------ */

export function parseJinaTitle(markdown: string, fallback: string): string {
  const match = /^Title:\s*(.+)$/m.exec(markdown);
  return (match?.[1] ?? fallback).trim().slice(0, 300);
}

export const jinaAdapter: RadarAdapter = {
  name: "jina",
  enabled: (env) => Boolean(env.RADAR_WEB_URLS),
  async collect(env) {
    const urls = splitList(env.RADAR_WEB_URLS, []);
    const headers: Record<string, string> = { Accept: "text/plain" };
    if (env.JINA_API_KEY) headers.Authorization = `Bearer ${env.JINA_API_KEY}`;

    const items: RawRadarItem[] = [];
    for (const pageUrl of urls) {
      const response = await fetchWithRetry(`https://r.jina.ai/${pageUrl}`, { headers }, { retryOnNetworkError: true });
      const text = await response.text();
      if (!response.ok) throw new Error(`Jina ${pageUrl} HTTP ${response.status}: ${text.slice(0, 200)}`);
      items.push({
        url: pageUrl,
        sourceType: "web",
        title: parseJinaTitle(text, pageUrl),
        description: "",
        content: text.slice(0, MAX_CONTENT_CHARS),
        starsCurrent: 0,
        starsVelocity24h: 0,
        topics: [],
      });
    }
    return items;
  },
};

/* ------------------------------------------------------------------ */
/* Apify (foydalanuvchi sozlagan Actor Task)                            */
/* ------------------------------------------------------------------ */

function pickString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function pickNumber(record: Record<string, unknown>, keys: readonly string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.round(value));
  }
  return 0;
}

export function mapApifyItem(record: Record<string, unknown>, sourceType: RadarSourceType): RawRadarItem | null {
  const url = pickString(record, ["url", "link", "postUrl"]);
  if (!/^https?:\/\//i.test(url)) return null;
  const content = pickString(record, ["text", "markdown", "description", "content"]);
  const title = pickString(record, ["title", "name"]) || content.split("\n")[0]?.slice(0, 200) || url;
  return {
    url,
    sourceType,
    title,
    description: content.slice(0, 1000),
    content: content.slice(0, MAX_CONTENT_CHARS),
    starsCurrent: pickNumber(record, ["stars", "likes", "views"]),
    starsVelocity24h: pickNumber(record, ["starsToday", "likes24h"]),
    topics: [],
  };
}

export const apifyAdapter: RadarAdapter = {
  name: "apify",
  enabled: (env) => Boolean(env.APIFY_TOKEN && env.APIFY_TASK_ID),
  async collect(env) {
    const sourceType: RadarSourceType = env.APIFY_SOURCE_TYPE === "telegram" ? "telegram" : "web";
    const url = `https://api.apify.com/v2/actor-tasks/${encodeURIComponent(env.APIFY_TASK_ID ?? "")}/run-sync-get-dataset-items?timeout=240`;
    const response = await fetchWithRetry(
      url,
      { method: "POST", headers: { Authorization: `Bearer ${env.APIFY_TOKEN ?? ""}`, "Content-Type": "application/json" }, body: "{}" },
      { maxRetries: 2, maxDelayMs: 30_000 },
    );
    const records = await readJson<unknown>(response, "Apify");
    if (!Array.isArray(records)) throw new Error("Apify: massiv kutilgan edi");
    return records.flatMap((record): RawRadarItem[] => {
      if (typeof record !== "object" || record === null) return [];
      const item = mapApifyItem(record as Record<string, unknown>, sourceType);
      return item ? [item] : [];
    });
  },
};

export const ALL_ADAPTERS: readonly RadarAdapter[] = [githubAdapter, youtubeAdapter, jinaAdapter, apifyAdapter];
