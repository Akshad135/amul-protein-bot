/**
 * Stock state: Amul sessions, product fetches, restock detection and alerts.
 *
 * Fetches happen once per region (substore), never per user. Any fresh fetch,
 * whether from the cron or from someone browsing, goes through `observe` so a
 * restock is never missed or alerted twice.
 */
import { Session, AmulError } from './amul.js'
import * as db from './db.js'
import { send, isUnreachable } from './tg.js'
import { alertView, healthView } from './views.js'

// Amul's Cloudflare cookies last ~30 min; renew well before that.
const SESSION_TTL = 15 * 60_000
// Browsing within this window reuses the last fetch.
const BROWSE_CACHE_MS = 30_000

const sessions = new Map() // region -> Session (per isolate)
const productCache = new Map() // region -> { at, products }

async function getSession(env, substore, fresh) {
  const key = substore || '_'
  if (!fresh) {
    const mem = sessions.get(key)
    if (mem && Date.now() - mem.at < SESSION_TTL) return mem
    const saved = await db.getMeta(env, `session:${key}`)
    if (saved) {
      try {
        const s = new Session(JSON.parse(saved))
        if (Date.now() - s.at < SESSION_TTL) {
          sessions.set(key, s)
          return s
        }
      } catch {
        // corrupt row: fall through to a new session
      }
    }
  }
  const s = await Session.open(substore || null)
  sessions.set(key, s)
  await db.setMeta(env, `session:${key}`, JSON.stringify(s))
  return s
}

/** Run `work` on a saved session; on any failure retry once on a brand-new one. */
async function withSession(env, substore, work) {
  try {
    return await work(await getSession(env, substore, false))
  } catch (err) {
    console.warn(`amul session retry (${substore || 'no region'}): ${err.message}`)
    sessions.delete(substore || '_')
    return work(await getSession(env, substore, true))
  }
}

/** 6-digit pincode -> substore, or null when Amul does not deliver there. */
export async function resolvePincode(env, pincode) {
  const cached = await db.cachedSubstore(env, pincode)
  if (cached !== undefined) return cached
  const substore = await withSession(env, null, (s) => s.lookupPincode(pincode))
  await db.cacheSubstore(env, pincode, substore)
  return substore
}

async function fetchProducts(env, substore) {
  const products = await withSession(env, substore, async (s) => {
    const list = await s.products({ category: env.CATEGORY || 'protein' })
    // Empty means the session lost its region binding, not "nothing in stock".
    if (!list.length) throw new AmulError('empty product list', 'EMPTY')
    return list
  })
  productCache.set(substore, { at: Date.now(), products })
  return products
}

/**
 * Products for browsing. Uses a 30 s cache unless `fresh`; any fresh fetch is
 * diffed against stored state and restock alerts go out.
 */
export async function getProducts(env, substore, { fresh = false } = {}) {
  const hit = productCache.get(substore)
  if (!fresh && hit && Date.now() - hit.at < BROWSE_CACHE_MS) return hit.products
  const products = await fetchProducts(env, substore)
  const restocked = await observe(env, substore, products)
  if (restocked.length) await notify(env, substore, products, restocked, { reminders: false })
  return products
}

/** Cron path: fresh fetch, alerts, and "keep reminding" reminders. */
export async function refresh(env, substore) {
  const products = await fetchProducts(env, substore)
  const restocked = await observe(env, substore, products)
  const sent = await notify(env, substore, products, restocked, { reminders: true })
  return { products: products.length, restocked: restocked.length, sent }
}

/**
 * Store the new stock state and return products that went sold out -> in stock.
 * The UPDATE is conditional on the old state, so when two fetches race only
 * one of them sees the transition (and only one alert goes out).
 * The first time a product is seen it is stored silently, never alerted.
 */
export async function observe(env, substore, products) {
  const { results } = await env.DB.prepare(
    'SELECT sku, in_stock, price, name FROM stock WHERE substore = ?'
  ).bind(substore).all()
  const prev = new Map(results.map((r) => [r.sku, r]))
  const now = Date.now()
  const ops = []

  for (const p of products) {
    const old = prev.get(p.sku)
    const inStock = p.inStock ? 1 : 0
    if (!old) {
      ops.push({
        stmt: env.DB.prepare(
          `INSERT INTO stock (substore, sku, name, in_stock, price, changed_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
        ).bind(substore, p.sku, p.name, inStock, p.price, now)
      })
    } else if (old.in_stock !== inStock) {
      ops.push({
        p,
        restock: inStock === 1,
        stmt: env.DB.prepare(
          `UPDATE stock SET in_stock = ?, price = ?, name = ?, changed_at = ?
            WHERE substore = ? AND sku = ? AND in_stock = ?`
        ).bind(inStock, p.price, p.name, now, substore, p.sku, old.in_stock)
      })
    } else if (old.price !== p.price || old.name !== p.name) {
      ops.push({
        stmt: env.DB.prepare('UPDATE stock SET price = ?, name = ? WHERE substore = ? AND sku = ?')
          .bind(p.price, p.name, substore, p.sku)
      })
    }
  }
  if (!ops.length) return []

  const res = await env.DB.batch(ops.map((o) => o.stmt))
  const restocked = []
  ops.forEach((o, i) => {
    if (!o.p || res[i].meta.changes !== 1) return
    console.log(`stock ${substore} ${o.p.sku} ${o.restock ? 'RESTOCK' : 'sold out'} "${o.p.name}"`)
    if (o.restock) restocked.push(o.p)
  })
  return restocked
}

/** Send restock alerts (and reminders in "keep reminding" mode). Returns messages sent. */
async function notify(env, substore, products, restocked, { reminders }) {
  if (!restocked.length && !reminders) return 0
  const remindMs = (Number(env.REMIND_MINUTES) || 15) * 60_000
  const bySku = new Map(products.map((p) => [p.sku, p]))
  const restockedSkus = new Set(restocked.map((p) => p.sku))
  const now = Date.now()
  let sent = 0

  for (const w of await db.watchers(env, substore)) {
    const p = bySku.get(w.sku)
    if (!p) continue
    let kind = null
    if (restockedSkus.has(w.sku)) kind = 'restock'
    else if (
      reminders && w.mode === 'repeat' && p.inStock && !w.acked &&
      now - (w.last_alert_at ?? 0) >= remindMs
    ) kind = 'reminder'
    if (!kind) continue

    try {
      await send(env, w.chat_id, alertView(p, w, kind, env))
      sent++
      if (w.mode === 'once') await db.removeTrack(env, w.chat_id, w.sku)
      else await db.markAlerted(env, w.chat_id, w.sku)
    } catch (err) {
      if (isUnreachable(err)) {
        // Keep their data; they come back by messaging the bot again.
        await db.updateUser(env, w.chat_id, { blocked: 1 })
      } else {
        console.error(`alert to ${w.chat_id} failed: ${err.message}`)
      }
    }
  }
  return sent
}

/** Cron entry: refresh every region someone is watching. */
export async function sweep(env) {
  const started = Date.now()
  const summary = { at: started, regions: {}, errors: [] }
  let substores = await db.watchedSubstores(env)
  // Nobody tracking: still check one region, so a broken Amul API is noticed.
  if (!substores.length) substores = [(await db.anySubstore(env)) ?? env.PROBE_SUBSTORE ?? 'gujarat']
  for (const substore of substores) {
    try {
      summary.regions[substore] = await refresh(env, substore)
    } catch (err) {
      summary.errors.push(`${substore}: ${err.message}`)
      console.error(`sweep ${substore} failed: ${err.message}`)
    }
  }
  summary.ms = Date.now() - started
  await db.setMeta(env, 'last_sweep', JSON.stringify(summary))
  await checkHealth(env, summary)
  return summary
}

/**
 * Send one sample "back in stock" alert to a single chat, built exactly like a
 * real one from one of their tracked products. Changes no state.
 */
export async function testAlert(env, chatId) {
  const { results } = await env.DB.prepare(
    `SELECT t.chat_id, t.sku, t.acked, t.last_alert_at, u.mode, u.pincode, u.substore
       FROM tracks t JOIN users u ON u.chat_id = t.chat_id
      WHERE t.chat_id = ? AND u.substore IS NOT NULL`
  ).bind(chatId).all()
  if (!results.length) return { sent: false, reason: 'chat tracks nothing (or has no pincode)' }
  const products = await getProducts(env, results[0].substore)
  const bySku = new Map(products.map((p) => [p.sku, p]))
  // A real alert is always for an in-stock product: use a tracked one if any
  // is in stock, else any in-stock product in their region.
  const tracked = results.find((w) => bySku.get(w.sku)?.inStock)
  const pick = tracked ?? results[0]
  const p = tracked ? bySku.get(tracked.sku) : products.find((x) => x.inStock)
  if (!p) return { sent: false, reason: 'nothing is in stock in this region' }
  await send(env, chatId, alertView(p, pick, 'restock', env))
  return { sent: true, sku: p.sku, name: p.name, mode: pick.mode }
}

// Failed checks in a row before the admin is told (filters one-off blips).
const FAILS_BEFORE_ALERT = 3
// While still failing, repeat the alert this often.
const REALERT_MS = 6 * 60 * 60_000

/**
 * Tell ADMIN_CHAT when Amul checks keep failing (API changed, blocked, ...),
 * again every 6 h while it lasts, and once when they recover.
 */
export async function checkHealth(env, summary, now = Date.now()) {
  if (!env.ADMIN_CHAT) return null
  const h = JSON.parse((await db.getMeta(env, 'health')) ?? 'null') ?? { fails: 0 }
  const failed = summary.errors.length > 0
  const since = h.since ?? now
  let kind = null
  if (failed) {
    h.fails += 1
    h.since ??= now
    h.errors = summary.errors
    if (h.fails >= FAILS_BEFORE_ALERT && (!h.alertedAt || now - h.alertedAt >= REALERT_MS)) {
      kind = h.alertedAt ? 'still' : 'down'
    }
  } else {
    if (h.alertedAt) kind = 'up'
    h.fails = 0
    h.since = h.alertedAt = h.errors = undefined
  }
  if (kind) {
    try {
      await send(env, env.ADMIN_CHAT, healthView(kind, { errors: summary.errors, fails: h.fails, since }, now))
      if (kind !== 'up') h.alertedAt = now
    } catch (err) {
      console.error(`health alert failed: ${err.message}`)
    }
  }
  await db.setMeta(env, 'health', JSON.stringify(h))
  return kind
}
