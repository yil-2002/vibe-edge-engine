import { z } from "zod";

/**
 * Worker (`/api/ingest`) va GitHub Actions radar skripti o'rtasidagi umumiy shartnoma.
 * Bu fayl hech qanday Cloudflare yoki Node API ishlatmaydi — ikkala muhitda ham import qilinadi.
 */

export const RADAR_SOURCE_TYPES = ["github", "youtube", "web", "telegram"] as const;
export const RADAR_CATEGORIES = ["mcp", "skill", "tool", "prompt"] as const;

export type RadarSourceType = (typeof RADAR_SOURCE_TYPES)[number];
export type RadarCategory = (typeof RADAR_CATEGORIES)[number];

/** Shell metabelgilari: buyruq zanjiri, o'zgaruvchi almashtirish va yo'naltirishga yo'l qo'ymaymiz. */
const SHELL_META = /[;&|`$<>\\\n\r]|\$\(/;
const MCP_CMD_PREFIX = /^claude mcp add(?:-json)?\s+\S/;

/**
 * `claude mcp add ...` buyrug'ini xavfsiz ko'rinishga keltiradi.
 * README yoki AI chiqishidagi zararli zanjirlangan buyruqlarni (`; rm -rf`, `$(curl ..)`) rad etadi.
 * Yaroqsiz bo'lsa `null` qaytaradi.
 */
export function sanitizeMcpInstallCmd(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cmd = raw.trim().replace(/\s+/g, " ");
  if (cmd.length > 500) return null;
  if (!MCP_CMD_PREFIX.test(cmd)) return null;
  if (SHELL_META.test(cmd)) return null;
  return cmd;
}

export const ingestItemSchema = z.object({
  url: z.url({ protocol: /^https?$/ }).max(2048),
  source_type: z.enum(RADAR_SOURCE_TYPES),
  title: z
    .string()
    .max(300)
    .transform((s) => s.replace(/\s+/g, " ").trim())
    .pipe(z.string().min(1)),
  summary: z.string().max(4000).default(""),
  stars_current: z.number().int().min(0).default(0),
  stars_velocity_24h: z.number().int().min(0).default(0),
  category: z.enum(RADAR_CATEGORIES),
  mcp_install_cmd: z
    .string()
    .max(500)
    .nullish()
    .transform((v) => sanitizeMcpInstallCmd(v)),
  // Kichik chegara: 25 ta element × 8k = ~200KB JSON — 10ms CPU ichida parse bo'ladi.
  llms_txt: z.string().max(8_000).nullish(),
  score: z.number().int().default(0),
});

export const ingestPayloadSchema = z.object({
  items: z.array(ingestItemSchema).min(1).max(25),
});

export type IngestItemInput = z.input<typeof ingestItemSchema>;
export type IngestItem = z.output<typeof ingestItemSchema>;
export type IngestPayload = z.output<typeof ingestPayloadSchema>;

export interface IngestResult {
  upserted: number;
  indexed: number;
  llmsStored: number;
}

/**
 * Radar elementining umumiy reytingi: 24 soatlik o'sish asosiy omil, umumiy yulduzlar log-shkalada.
 */
export function computeRadarScore(starsCurrent: number, velocity24h: number): number {
  const stars = Math.max(0, starsCurrent);
  const velocity = Math.max(0, velocity24h);
  return Math.round(velocity * 10 + Math.log10(stars + 1) * 25);
}

/** R2 dagi llms.txt kaliti — URL dan barqaror (deterministik) kalit. */
export async function llmsKeyForUrl(url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `llms/${hex.slice(0, 32)}.txt`;
}
