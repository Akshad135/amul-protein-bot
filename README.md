# Amul Protein Watch — Telegram bot

Telegram bot that watches [shop.amul.com](https://shop.amul.com/en/browse/protein)
and messages you when a protein product you ⭐ comes back in stock at your pincode.
Runs on Cloudflare Workers + D1 (free tier). No server.

## Features

- **🥛 Products** — paged list of all protein products for your pincode: stock, units left, price; filter "in stock only"; tap for a product card with image, benefits, buy link.
- **⭐ Favourites** — tap ⭐ on any product; the favourites view shows live stock.
- **📍 Pincodes** — save up to 5 pincodes, tap to switch the active one, 🗑 to remove.
  The bot *asks* for the pincode — no `/cmd <arg>` typing.
- **🔔 Alerts** — per user:
  - 🔁 *Every restock* — one alert each time it comes back.
  - 1️⃣ *Just once* — one alert, then it leaves favourites.
  - ⏰ *Keep reminding* — reminds every `REMIND_MINUTES` while in stock until “Got it”.
  - ⏸ Pause / ▶️ resume.
- Persistent bottom keyboard (🥛 ⭐ 📍 🔔), inline buttons everywhere, messages edit in place.
- Checks every minute. One Amul request per **region**, not per user.

## How Amul stock works (no official API)

1. `GET /user/info.js` → Cloudflare cookies + session `tid`.
2. `GET /entity/pincode?...` → pincode → substore (region), e.g. `380015 → gujarat`.
3. `PUT /entity/ms.settings/_/setPreferences` `{"data":{"store":"gujarat"}}` → binds the session to the region.
4. `GET /api/1/entity/ms.products?...` → products; in stock = `available == 1` and quantity above the low-stock reserve.

Calls 2–4 need header `tid = "<ts>:<rand>:" + sha256("<storeId>:<ts>:<rand>:<session tid>")`.
See `src/amul.js`. Amul can change this at any time; if checks start failing, look there first.

## Deploy

```bash
npm install
npx wrangler login
npx wrangler d1 create amul-protein-bot          # paste database_id into wrangler.toml
npm run db:migrate
npx wrangler secret put BOT_TOKEN                # from @BotFather
openssl rand -hex 32 | npx wrangler secret put WEBHOOK_SECRET
npm run deploy
# then open once (registers webhook + command menu):
#   https://amul-protein-bot.<your-subdomain>.workers.dev/setup?key=<WEBHOOK_SECRET>
```

Make it private: set `ALLOWED_USERS = "id1,id2"` in `wrangler.toml` (Telegram user IDs; a
blocked user is shown their ID) and `npm run deploy`.

## Operate

```bash
npm test                                          # full flow vs live Amul, fake Telegram
npm run tail                                      # live logs
curl "https://<worker>/sweep?key=<WEBHOOK_SECRET>" # force a stock check
```

In the bot: `/status` shows when stock was last checked.

## Layout

| File | Role |
| --- | --- |
| `src/index.js` | Worker entry: webhook, `/setup`, `/sweep`, cron |
| `src/bot.js` | Commands, menu buttons, pincode conversation, button taps |
| `src/views.js` | All message text + keyboards |
| `src/stock.js` | Amul sessions, product cache, restock detection, alerts |
| `src/amul.js` | shop.amul.com client |
| `src/db.js` | D1 queries |
| `migrations/` | D1 schema |
