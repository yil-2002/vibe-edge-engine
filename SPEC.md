# SPEC: VibeEdge Engine ($0 Gibrid Stack)

## 1. Fayl daraxti
- `.github/workflows/`: `deploy.yml` (main push -> D1 migratsiya + wrangler deploy), `radar.yml` (har 6 soatda + manual)
- `scripts/radar/`: `run.ts`, `adapters.ts`
- `src/db/`: `schema.ts`, `index.ts`
- `src/services/`: `ai.ts`, `forwarder.ts`, `vault.ts`, `logger.ts`
- `src/bot/admin.ts`, `src/mcp/server.ts`, `src/types.ts`, `src/index.ts`
- `drizzle.config.ts`, `wrangler.toml`, `tsconfig.json`, `package.json`

## 2. Bindinglar (`wrangler.toml`)
- D1: `DB`, KV: `ALBUM_KV`, R2: `STORAGE`, Vectorize: `VECTOR_INDEX` (1024 dim, `bge-m3`), AI: `AI`
- Secrets: `BOT_TOKEN`, `WEBHOOK_SECRET`, `ADMIN_PASSWORD`, `LOG_CHAT_ID`, `INTERNAL_API_SECRET`, `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`

## 3. D1 Sxemasi (`src/db/schema.ts`, Drizzle ORM)
1. `routes`: `id` PK, `source_chat_id`, `target_chat_id`, `mode` (`copy`|`forward`), `is_active` bool, `remove_links` bool, `custom_footer` nullable, `created_at`
2. `filters`: `id` PK, `route_id` FK->routes.id, `type` (`blacklist`|`whitelist`|`replace`), `pattern`, `replacement` nullable
3. `radar_items`: `id` PK, `url` unique, `source_type` (`github`|`youtube`|`web`|`telegram`), `title`, `summary`, `stars_current` int, `stars_velocity_24h` int, `category` (`mcp`|`skill`|`tool`|`prompt`), `mcp_install_cmd` nullable, `llms_r2_key` nullable, `score` int, `updated_at`
4. `vault_items`: `id` PK, `title`, `note` nullable, `source_url` nullable, `r2_image_key` nullable, `tags` nullable, `created_at`

## 4. Modullar
- **Modul A (`forwarder.ts`, `admin.ts`, `logger.ts`):**
  Zero Re-Upload (`copyMessage`/`copyMessages`/`forwardMessage`). `channel_post`, `edited_channel_post`, `message` ni ushlash. `media_group_id` kelsa `ALBUM_KV` ga yig‘ib, Upstash QStash bilan 2s keyin `/api/flush-album` orqali `copyMessages` qilish. Blacklist/whitelist/regex filtrlar, `remove_links`, `custom_footer`. `429 retry_after` retry. Xatolarni `LOG_CHAT_ID` ga Self-Healing prompt bilan yuborish. Admin panel (`ADMIN_PASSWORD`): `/start`, `/add_route`, `/routes`, `/add_filter`, `/id`, `/vault`, `/build <id>`.
- **Modul B (`ai.ts`, `vault.ts`):**
  `embedText` (Workers AI `@cf/baai/bge-m3`), `generateCompletion` (OpenAI-mos `AI_BASE_URL`/`AI_API_KEY`/`AI_MODEL`). `saveToVault`: rasm R2 ga, matn/link D1 + Vectorize ga (LLM chaqirmasdan). `buildVaultPackage(vaultId)`: vault + Vectorize top `radar_items` + R2 `llms.txt` -> `READY_TO_BUILD.md` (`/build <id>` Telegramga `.md` hujjat qilib yuboradi).
- **Modul C (`/api/ingest`, `scripts/radar/*`, workflows):**
  `/api/ingest` (`INTERNAL_API_SECRET`): D1 upsert + R2 `llms.txt` + Vectorize index. `scripts/radar/run.ts` + `adapters.ts`: GitHub GraphQL (`mcp`, `claude-code`, `agent-skills` 24h velocity + README) va ENV orqali YouTube/Jina/Apify adapterlari; `AI_BASE_URL` bilan `llms.txt` va `claude mcp add` ajratib `/api/ingest` ga yuborish.
- **Modul D (`src/mcp/server.ts`):**
  `/mcp` (`INTERNAL_API_SECRET`), 4 ta tool: `search_radar(query, category?)`, `get_trending_mcps(limit?)`, `get_llms_txt(item_id)`, `build_vault_package(vault_id)`.

## 5. Ishga tushirish buyrug‘i
Hech qayerda `// TODO`, `placeholder` yoki `any` qoldirma. Har bir moduldan keyin `npm run typecheck` qil, 6-qadamda `vitest` testlari (`npm test`) va 7-qadamda self-review bajar. Yakunida o‘zbekcha hisobot, `wrangler` buyruqlari va `claude mcp add` buyrug‘ini chiqar. Boshla!
