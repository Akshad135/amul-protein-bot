/**
 * Worker entry.
 *   POST /telegram         Telegram webhook (checked with WEBHOOK_SECRET)
 *   GET  /setup?key=…      register webhook + command menu (run once after deploy)
 *   GET  /sweep?key=…      run a stock check now
 *   GET  /testalert?key=…&chat=ID  send one sample restock alert to that chat
 *                          (&kind=health: sample "Amul checks failing" alert)
 *   cron (every minute)    stock check + alerts
 */
import { handleUpdate } from './bot.js'
import { sweep, testAlert } from './stock.js'
import { tg, send } from './tg.js'
import { healthView } from './views.js'

const COMMANDS = [
  { command: 'products', description: '🥛 All protein products' },
  { command: 'favourites', description: '⭐ Your shortlist' },
  { command: 'tracking', description: '🔔 Products you get alerts for' },
  { command: 'setpincode', description: '📮 Add a pincode' },
  { command: 'pincodes', description: '📍 Switch or remove pincodes' },
  { command: 'settings', description: '⚙️ Alert mode and pause' },
  { command: 'status', description: '🩺 When stock was last checked' },
  { command: 'help', description: 'ℹ️ How it works' }
]

async function setup(env, origin) {
  const call = (method, payload) =>
    tg(env, method, payload).then(() => 'ok', (err) => err.message)
  return {
    webhook: await call('setWebhook', {
      url: `${origin}/telegram`,
      secret_token: env.WEBHOOK_SECRET,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: true
    }),
    commands: await call('setMyCommands', { commands: COMMANDS }),
    short_description: await call('setMyShortDescription', {
      short_description: 'Alerts when Amul protein products are back in stock at your pincode. Unofficial — not affiliated with Amul.'
    }),
    description: await call('setMyDescription', {
      description:
        'I watch shop.amul.com every minute and message you the moment a protein product you track is back in stock at your pincode.\n\nTap Start to begin.'
    }),
    // Read back what Telegram actually stored.
    stored: {
      short_description: await tg(env, 'getMyShortDescription').then((r) => r.short_description, (e) => e.message),
      description: await tg(env, 'getMyDescription').then((r) => r.description, (e) => e.message)
    }
  }
}

const keyOk = (url, env) => Boolean(env.WEBHOOK_SECRET) && url.searchParams.get('key') === env.WEBHOOK_SECRET

export default {
  async fetch(req, env) {
    const url = new URL(req.url)

    if (req.method === 'POST' && url.pathname === '/telegram') {
      if (!env.WEBHOOK_SECRET || req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
        return new Response('forbidden', { status: 403 })
      }
      const update = await req.json().catch(() => null)
      if (update) {
        try {
          await handleUpdate(env, update)
        } catch (err) {
          // Answer 200 anyway so Telegram does not retry the same update forever.
          console.error(`update ${update.update_id} failed: ${err.stack ?? err}`)
        }
      }
      return new Response('ok')
    }

    if (url.pathname === '/setup') {
      if (!keyOk(url, env)) return new Response('forbidden', { status: 403 })
      return Response.json(await setup(env, url.origin))
    }

    if (url.pathname === '/sweep') {
      if (!keyOk(url, env)) return new Response('forbidden', { status: 403 })
      return Response.json(await sweep(env))
    }

    if (url.pathname === '/testalert') {
      if (!keyOk(url, env)) return new Response('forbidden', { status: 403 })
      const chat = Number(url.searchParams.get('chat'))
      if (!Number.isSafeInteger(chat) || chat === 0) return new Response('chat=<id> required', { status: 400 })
      if (url.searchParams.get('kind') === 'health') {
        const sample = { errors: ['gujarat: GET /api/1/entity/ms.products -> HTTP 401: Unauthorized'], fails: 3, since: Date.now() - 3 * 60_000 }
        await send(env, chat, healthView('down', sample))
        return Response.json({ sent: true, kind: 'health' })
      }
      return Response.json(await testAlert(env, chat))
    }

    if (url.pathname === '/') return new Response('Amul protein bot is running.')
    return new Response('not found', { status: 404 })
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(sweep(env))
  }
}
