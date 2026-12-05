import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeD1, fakeTelegram } from './harness.mjs'
import { checkHealth } from '../src/stock.js'
import { Session } from '../src/amul.js'

const ADMIN = 777
const env = { DB: makeD1(), BOT_TOKEN: 'x', ADMIN_CHAT: String(ADMIN) }
const tgApi = fakeTelegram()
const sent = () => tgApi.calls.filter((c) => c.method === 'sendMessage')
const MIN = 60_000

test('admin is told after 3 failed checks, every 6 h while down, and on recovery', async () => {
  const bad = { at: 0, errors: ['gujarat: GET /api/1/entity/ms.products -> HTTP 401: Unauthorized'] }
  const ok = { at: 0, errors: [] }
  const t0 = Date.UTC(2026, 0, 1)
  const run = async (s, t) => { tgApi.clear(); return checkHealth(env, s, t) }

  assert.equal(await run(ok, t0), null)
  assert.equal(await run(bad, t0 + 1 * MIN), null)
  assert.equal(await run(bad, t0 + 2 * MIN), null)
  assert.equal(sent().length, 0)

  assert.equal(await run(bad, t0 + 3 * MIN), 'down')
  const down = sent()[0].payload
  assert.equal(String(down.chat_id), String(ADMIN))
  assert.match(down.text, /Amul checks are failing/)
  assert.match(down.text, /HTTP 401: Unauthorized/)

  assert.equal(await run(bad, t0 + 4 * MIN), null) // no spam
  assert.equal(await run(bad, t0 + 3 * MIN + 6 * 60 * MIN), 'still')
  assert.match(sent()[0].payload.text, /still failing/)

  assert.equal(await run(ok, t0 + 7 * 60 * MIN), 'up')
  assert.match(sent()[0].payload.text, /recovered.*\n\nBack to normal after 7 h/s)
  assert.equal(await run(ok, t0 + 7 * 60 * MIN + MIN), null)

  // A single blip after recovery stays quiet.
  assert.equal(await run(bad, t0 + 8 * 60 * MIN), null)
  assert.equal(await run(ok, t0 + 8 * 60 * MIN + MIN), null)
  assert.equal(sent().length, 0)
})

test('no ADMIN_CHAT: health checks are off', async () => {
  assert.equal(await checkHealth({ DB: makeD1() }, { at: 0, errors: ['x'] }), null)
})

test('schema drift and HTTP errors surface as clear errors', async () => {
  const real = globalThis.fetch
  let products
  globalThis.fetch = async (url) => {
    if (String(url).includes('/user/info.js')) return new Response('session = {"tid":"abc"};')
    if (String(url).includes('setPreferences')) return new Response('{}')
    return products()
  }
  try {
    const s = await Session.open('gujarat')
    products = () => Response.json({ data: [{ sku: 'A', name: 'n', price: 1, inventory_quantity: 3 }] })
    await assert.rejects(s.products(), /missing field\(s\): available/)
    products = () => new Response('<html><title>Just a moment...</title><body>Cloudflare</body></html>', { status: 403 })
    await assert.rejects(s.products(), /HTTP 403: Just a moment\.\.\. Cloudflare/)
    products = () => Response.json({ error: 'nope' })
    await assert.rejects(s.products(), /no data array: \{"error":"nope"\}/)
    products = () => Response.json({ data: [{ sku: 'A', name: 'n', price: 1, available: 1, inventory_quantity: 3 }] })
    assert.equal((await s.products()).length, 1)
  } finally {
    globalThis.fetch = real
  }
})
