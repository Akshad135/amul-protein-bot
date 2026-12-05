# Amul Protein Watch — Telegram bot

Telegram bot that watches [shop.amul.com](https://shop.amul.com/en/browse/protein)
and messages you when a protein product you track comes back in stock at your pincode.
Runs on Cloudflare Workers + D1 (free tier). No server.

**Use it:** [@AmulProteinWatchBot](https://t.me/AmulProteinWatchBot) — open it in Telegram and tap Start.

## Features

- **🥛 Products** — one clean message with every protein product for your pincode, split into
  *In stock* / *Sold out*, price and 🔥 low-stock hints. Product names are tap-to-open links
  (`t.me/<bot>?start=p_<sku>`), so there is no wall of buttons. "In stock only" filter.
- **Product card** — image, stock, price, max per order, benefits; buttons ⭐ Favourite,
  🔔 Track, 🛒 Buy on Amul.
- **⭐ Favourites** — your shortlist (no alerts by itself). Numbered list; tap a number to turn
  tracking on/off without digging through the full list.
- **🔔 Tracking** — products that send alerts. Tap ✖️ number to stop tracking.
- **📍 Pincodes** — save up to 5, tap to switch the active one, 🗑 to remove.
  The bot *asks* for the pincode — no `/cmd <arg>` typing.
- **⚙️ Settings** — alert mode per user:
  - 🔁 *Every restock* — one alert each time it comes back.
  - 1️⃣ *Just once* — one alert, then tracking turns off (favourite stays).
  - ⏰ *Keep reminding* — reminds every `REMIND_MINUTES` while in stock until “Got it”.
  - ⏸ Pause / ▶️ resume.
- Persistent bottom keyboard (🥛 ⭐ 🔔 📍 ⚙️), messages edit in place.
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
pnpm install
pnpm wrangler login
pnpm wrangler d1 create amul-protein-bot          # paste database_id into wrangler.toml
pnpm db:migrate                               # also after pulling new migrations
pnpm wrangler secret put BOT_TOKEN                # from @BotFather
openssl rand -hex 32 | pnpm wrangler secret put WEBHOOK_SECRET
pnpm run deploy
# then open once (registers webhook + command menu):
#   https://amul-protein-bot.<your-subdomain>.workers.dev/setup?key=<WEBHOOK_SECRET>
```

`BOT_USERNAME` in `wrangler.toml` must match your bot's @username (used for product links).

Make it private: set `ALLOWED_USERS = "id1,id2"` in `wrangler.toml` (Telegram user IDs; a
blocked user is shown their ID) and `pnpm run deploy`.

## Operate

```bash
pnpm test                                          # full flow vs live Amul, fake Telegram
pnpm tail                                      # live logs
curl "https://<worker>/sweep?key=<WEBHOOK_SECRET>" # force a stock check
curl "https://<worker>/testalert?key=<WEBHOOK_SECRET>&chat=<chat_id>" # sample restock alert
curl "https://<worker>/testalert?key=<WEBHOOK_SECRET>&chat=<chat_id>&kind=health" # sample breakage alert
```

In the bot: `/status` shows when stock was last checked.

**Breakage alerts.** Amul's API is private and can change. Set `ADMIN_CHAT` to your Telegram
chat ID (`pnpm wrangler secret put ADMIN_CHAT`) and the bot messages you, with the exact
errors, after 3 failed checks in a row; again every 6 h while it stays broken; and once when it
recovers. A check also fails if products stop carrying the fields stock detection needs
(`sku`, `name`, `price`, `available`, `inventory_quantity`), so a silent API change can't make
everything look sold out. The cron checks every
minute even when nobody tracks anything (it probes one region, default `gujarat`).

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
| `scripts/avatar.mjs` | Builds `assets/avatar.png` (Amul wordmark + bell) — upload via @BotFather `/setuserpic` |
