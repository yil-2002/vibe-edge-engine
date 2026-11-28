import { assertAiConfig, AiRequestError, chatCompletion, parseJsonFromText } from "../../src/shared/openai";
import {
  computeRadarScore,
  RADAR_CATEGORIES,
  sanitizeMcpInstallCmd,
  type IngestItemInput,
  type RadarCategory,
} from "../../src/shared/radar";
import { extractEnvKeys, extractMcpCommandFromReadme, guessCategory, type RadarEnv, type RawRadarItem } from "./adapters";

/** AI dan kutiladigan tahlil. */
export interface Enrichment {
  summary: string;
  category: RadarCategory;
  mcpInstallCmd: string | null;
  envKeys: string[];
  llmsTxt: string;
}

const LLMS_TXT_LIMIT = 8_000;

/** Bitta provayder va uning (vergul/yangi qator bilan ajratilgan) kalitlari; tugagan kalitlar eslab qolinadi. */
interface AiProvider {
  label: string;
  baseUrl: string;
  model: string;
  keys: string[];
  exhausted: Set<number>;
}

export interface AiPool {
  providers: AiProvider[];
  exhaustedLogged?: boolean;
}

function providerFromEnv(label: string, baseUrl?: string, apiKey?: string, model?: string): AiProvider | null {
  const keys = (apiKey ?? "").split(/[,\n]+/).map((k) => k.trim()).filter(Boolean);
  try {
    const cfg = assertAiConfig({ baseUrl, apiKey: keys[0], model });
    return { label, baseUrl: cfg.baseUrl, model: cfg.model, keys, exhausted: new Set() };
  } catch {
    return null;
  }
}

export function aiConfigFromEnv(env: RadarEnv): AiPool | null {
  const providers = [
    providerFromEnv("primary", env.AI_BASE_URL, env.AI_API_KEY, env.AI_MODEL),
    providerFromEnv("fallback", env.AI_FALLBACK_BASE_URL, env.AI_FALLBACK_API_KEY, env.AI_FALLBACK_MODEL),
  ].filter((p): p is AiProvider => p !== null);
  return providers.length > 0 ? { providers } : null;
}

function isCategory(value: unknown): value is RadarCategory {
  return typeof value === "string" && (RADAR_CATEGORIES as readonly string[]).includes(value);
}

/** `llms.txt` (llmstxt.org uslubida): sarlavha, qisqa tavsif, o'rnatish, ENV, hujjat. */
export function buildLlmsTxt(
  item: Pick<RawRadarItem, "title" | "url">,
  summary: string,
  mcpInstallCmd: string | null,
  envKeys: readonly string[],
  docs: string,
): string {
  const parts = [`# ${item.title}`, "", `> ${summary.replace(/\n+/g, " ").trim() || item.title}`, "", `- Manba: ${item.url}`];
  if (mcpInstallCmd) parts.push("", "## O'rnatish (Claude Code)", "```bash", mcpInstallCmd, "```");
  if (envKeys.length > 0) parts.push("", "## Kerakli ENV", ...envKeys.map((k) => `- \`${k}\``));
  const head = parts.join("\n");
  const room = LLMS_TXT_LIMIT - head.length - 20;
  const body = docs.trim();
  if (!body || room <= 200) return head.slice(0, LLMS_TXT_LIMIT);
  return `${head}\n\n## Hujjat\n${body.length > room ? `${body.slice(0, room - 1)}…` : body}`;
}

/** AI siz (yoki AI xatosida) — README dan deterministik tahlil. */
export function heuristicEnrichment(item: RawRadarItem): Enrichment {
  const summary = (item.description || item.content.split("\n").find((l) => l.trim() && !l.startsWith("#")) || item.title)
    .trim()
    .slice(0, 400);
  const mcpInstallCmd = sanitizeMcpInstallCmd(extractMcpCommandFromReadme(item.content));
  const envKeys = extractEnvKeys(item.content);
  return {
    summary,
    category: guessCategory(item),
    mcpInstallCmd,
    envKeys,
    llmsTxt: buildLlmsTxt(item, summary, mcpInstallCmd, envKeys, item.content.slice(0, 5000)),
  };
}

interface AiEnrichmentJson {
  summary?: unknown;
  category?: unknown;
  mcp_install_cmd?: unknown;
  env_keys?: unknown;
  llms_txt?: unknown;
}

/** AI javobini qat'iy tekshiradi; yaroqsiz maydonlar heuristikadan olinadi. */
export function mergeAiEnrichment(item: RawRadarItem, raw: unknown, fallback: Enrichment): Enrichment {
  const data = (typeof raw === "object" && raw !== null ? raw : {}) as AiEnrichmentJson;
  const summary = typeof data.summary === "string" && data.summary.trim() ? data.summary.trim().slice(0, 600) : fallback.summary;
  const category = isCategory(data.category) ? data.category : fallback.category;
  // README dagi aniq buyruq AI taklifidan ustun (to'qib chiqarilish xavfi yo'q).
  const mcpInstallCmd =
    fallback.mcpInstallCmd ?? sanitizeMcpInstallCmd(typeof data.mcp_install_cmd === "string" ? data.mcp_install_cmd : null);
  const envKeys = Array.isArray(data.env_keys)
    ? [...new Set(data.env_keys.filter((k): k is string => typeof k === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(k)))].slice(0, 15)
    : fallback.envKeys;
  const docs = typeof data.llms_txt === "string" && data.llms_txt.trim() ? data.llms_txt : item.content.slice(0, 5000);
  return { summary, category, mcpInstallCmd, envKeys, llmsTxt: buildLlmsTxt(item, summary, mcpInstallCmd, envKeys, docs) };
}

const ENRICH_PROMPT = `Sen developer-tool tahlilchisisan. Berilgan repo/video/sahifa matnidan FAQAT JSON qaytar:
{"summary": "1-2 gaplik o'zbekcha tavsif",
 "category": "mcp" | "skill" | "tool" | "prompt",
 "mcp_install_cmd": "claude mcp add ... (faqat matnda aniq ko'rsatilgan yoki npm/uvx paket nomidan to'g'ridan-to'g'ri chiqadigan bo'lsa, aks holda null)",
 "env_keys": ["KERAKLI_ENV_KALITLARI"],
 "llms_txt": "LLM uchun ixcham hujjat: nima qiladi, asosiy buyruqlar/toollar, sozlash. 3000 belgigacha, markdown"}
Hech narsani to'qib chiqarma.`;

export async function enrichItem(item: RawRadarItem, ai: AiPool | null): Promise<Enrichment> {
  const fallback = heuristicEnrichment(item);
  if (!ai) return fallback;
  const messages = [
    { role: "system" as const, content: ENRICH_PROMPT },
    {
      role: "user" as const,
      content: `Nomi: ${item.title}\nURL: ${item.url}\nManba: ${item.sourceType}\nTavsif: ${item.description}\n\n${item.content.slice(0, 12_000)}`,
    },
  ];
  for (const provider of ai.providers) {
    for (let i = 0; i < provider.keys.length; i++) {
      if (provider.exhausted.has(i)) continue;
      try {
        const text = await chatCompletion(
          { baseUrl: provider.baseUrl, apiKey: provider.keys[i]!, model: provider.model },
          { json: true, maxTokens: 1500, temperature: 0.1, timeoutMs: 90_000, maxRetries: 0, messages },
        );
        return mergeAiEnrichment(item, parseJsonFromText(text), fallback);
      } catch (error) {
        if (!(error instanceof AiRequestError) || !(error.status === 429 || error.status >= 500)) throw error;
        if (!provider.exhausted.has(i)) {
          provider.exhausted.add(i);
          console.log(`[radar] ai: ${provider.label} key ${i + 1}/${provider.keys.length} got ${error.status}, switching`);
        }
      }
    }
  }
  if (!ai.exhaustedLogged) {
    ai.exhaustedLogged = true;
    console.log("[radar] ai: all providers/keys exhausted, using heuristic enrichment");
  }
  return fallback;
}

export function toIngestItem(item: RawRadarItem, enrichment: Enrichment): IngestItemInput {
  return {
    url: item.url,
    source_type: item.sourceType,
    title: item.title.slice(0, 300),
    summary: enrichment.summary.slice(0, 4000),
    stars_current: item.starsCurrent,
    stars_velocity_24h: item.starsVelocity24h,
    category: enrichment.category,
    mcp_install_cmd: enrichment.mcpInstallCmd,
    llms_txt: enrichment.llmsTxt.slice(0, 8000),
    score: computeRadarScore(item.starsCurrent, item.starsVelocity24h),
  };
}
