import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const routes = sqliteTable(
  "routes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceChatId: text("source_chat_id").notNull(),
    targetChatId: text("target_chat_id").notNull(),
    mode: text("mode", { enum: ["copy", "forward"] }).notNull().default("copy"),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    removeLinks: integer("remove_links", { mode: "boolean" }).notNull().default(false),
    customFooter: text("custom_footer"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (t) => [index("routes_source_idx").on(t.sourceChatId, t.isActive)],
);

export const filters = sqliteTable(
  "filters",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    routeId: integer("route_id")
      .notNull()
      .references(() => routes.id, { onDelete: "cascade" }),
    type: text("type", { enum: ["blacklist", "whitelist", "replace"] }).notNull(),
    pattern: text("pattern").notNull(),
    replacement: text("replacement"),
  },
  (t) => [index("filters_route_idx").on(t.routeId)],
);

export const radarItems = sqliteTable(
  "radar_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    url: text("url").notNull().unique(),
    sourceType: text("source_type", { enum: ["github", "youtube", "web", "telegram"] }).notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    starsCurrent: integer("stars_current").notNull().default(0),
    starsVelocity24h: integer("stars_velocity_24h").notNull().default(0),
    category: text("category", { enum: ["mcp", "skill", "tool", "prompt"] }).notNull(),
    mcpInstallCmd: text("mcp_install_cmd"),
    llmsR2Key: text("llms_r2_key"),
    score: integer("score").notNull().default(0),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (t) => [
    index("radar_category_velocity_idx").on(t.category, t.starsVelocity24h),
    index("radar_score_idx").on(t.score),
  ],
);

export const vaultItems = sqliteTable("vault_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  note: text("note"),
  sourceUrl: text("source_url"),
  r2ImageKey: text("r2_image_key"),
  tags: text("tags"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

export type Route = typeof routes.$inferSelect;
export type NewRoute = typeof routes.$inferInsert;
export type Filter = typeof filters.$inferSelect;
export type NewFilter = typeof filters.$inferInsert;
export type RadarItem = typeof radarItems.$inferSelect;
export type NewRadarItem = typeof radarItems.$inferInsert;
export type VaultItem = typeof vaultItems.$inferSelect;
export type NewVaultItem = typeof vaultItems.$inferInsert;

/**
 * Kanal sinxronizatorining jonli holati (`sync:status`) va jonli xabar manzili (`sync:live`).
 * KV emas: har bir necha soniyalik yozuv KV bepul limitini (1000 yozuv/kun) tugatadi va
 * KV o'qishlari 60 s gacha eskirgan bo'lishi mumkin.
 */
export const syncKv = sqliteTable("sync_kv", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
