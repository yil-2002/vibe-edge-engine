# Loyiha: VibeEdge Engine (Cloudflare Workers + GitHub Actions)

## Kontekst va Ruxsatlar
Bu foydalanuvchining shaxsiy dasturlash samaradorligi va kontent marshrutlash platformasidir.
- Barcha Telegram kanal va guruhlar foydalanuvchining o‘ziga tegishli yoki u boshqaradigan (bot rasman Administrator qilib qo‘shilgan) kanallardir.
- Barcha tashqi ma’lumot manbalari rasmiy HTTP API, webhook yoki foydalanuvchi sozlagan endpointlar orqali ulanadi.
- Barcha AI so‘rovlari muhit o‘zgaruvchilari (`AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`) orqali sozlanadigan standart OpenAI-mos HTTP mijoz orqali ishlaydi.

## Arxitektura ($0 Gibrid Serverless Stack)
- **Runtime:** Cloudflare Workers (Free Tier, TypeScript strict, Hono)
- **Bot freymvorki:** `grammY` (Webhook rejimi)
- **Ma’lumotlar bazasi:** Cloudflare D1 (SQLite) + Drizzle ORM
- **Xotira va Qidiruv:** Cloudflare R2 (rasmlar, `llms.txt`, hujjatlar), Cloudflare KV (albom buferi), Cloudflare Vectorize (semantik qidiruv)
- **Albomlarni jamlash:** Upstash QStash (2 soniyalik kechiktirilgan callback `/api/flush-album` ga)
- **Rejali ma’lumot yig‘ish:** GitHub Actions (har 6 soatda) -> tozalangan JSON ni Worker `/api/ingest` ga yuboradi
- **Embeddinglar:** Cloudflare Workers AI (`@cf/baai/bge-m3`)
- **Claude Code ulanishi:** Remote MCP Server (`/mcp`), `@modelcontextprotocol/sdk` asosida

## Qat’iy Muhandislik Qoidalari
1. **Sifatni yo‘qotmasdan forward qilish:** Doim Telegramning rasmiy `copyMessage`, `copyMessages` va `forwardMessage` metodlaridan foydalan. Forward paytida media fayllarni hech qachon yuklab olma va qayta jo‘natma. `channel_post`, `edited_channel_post` va `message` hodisalarini ushla.
2. **10ms CPU chegarasi (Free Tier):** Worker endpointlarini maksimal yengil (faqat I/O) qilib yoz. Og‘ir tahlil va rejali skanerlashni GitHub Actions skriptlariga (`scripts/radar/`) o‘tkaz.
3. **Smart Vault (Tez saqlash -> So‘rovda tayyor fayl):**
   - Saqlashda: rasmni R2 ga, link/izoh/metama’lumotni D1 (`vault_items`) ga va vektorini Vectorize ga yoz. Saqlash paytida og‘ir AI chaqiruvlari qilma.
   - So‘ralganda (Bot yoki MCP `build_vault_package` orqali): saqlangan elementni + bazadagi mos `radar_items` va R2 dagi `llms.txt` hujjatlarini yig‘ib, sozlangan AI orqali bitta to‘liq, ishga tayyor `READY_TO_BUILD.md` faylini yaratib ber.
4. **Avto `llms.txt` va 1-bosishda MCP:** Topilgan har bir GitHub tool/MCP uchun `claude mcp add ...` buyrug‘i, kerakli ENV kalitlari va qisqa `llms.txt` ni R2 da saqla.
5. **Self-Healing loglar:** Kutilmagan xatoliklarni ushla, sababini va Claude Code uchun tayyor tuzatish promptini `LOG_CHAT_ID` ga yubor.
6. **Xavfsizlik:** `/webhook` da `X-Telegram-Bot-Api-Secret-Token`, `/api/*` va `/mcp` da Bearer `INTERNAL_API_SECRET` ni tekshir. Admin buyruqlari faqat `/auth <ADMIN_PASSWORD>` orqali sessiya ochgan foydalanuvchilar uchun (`ALBUM_KV`: `admin:auth:<id>`, 5 xatoda 15 daq blok).
