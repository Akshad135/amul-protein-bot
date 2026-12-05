import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeD1, fakeTelegram, msg, tap, render } from './harness.mjs'
import { handleUpdate } from '../src/bot.js'
import { sweep, testAlert } from '../src/stock.js'
import { splitName } from '../src/views.js'

const env = {
  DB: makeD1(), BOT_TOKEN: 'x', BOT_USERNAME: 'AmulProteinWatchBot',
  CATEGORY: 'protein', REMIND_MINUTES: '15', ALLOWED_USERS: ''
}
const tgApi = fakeTelegram()
const PRINT = process.env.PRINT === '1'
// Last message-producing call (taps also end with answerCallbackQuery).
const last = () => tgApi.calls.filter((c) => c.method !== 'answerCallbackQuery').at(-1)
const toast = () => tgApi.calls.find((c) => c.method === 'answerCallbackQuery')?.payload.text ?? ''
const step = async (update) => {
  tgApi.clear()
  await handleUpdate(env, update)
  if (PRINT) console.log(tgApi.calls.map(render).join('\n') + '\n')
  return tgApi.calls
}
const q = (sql, ...args) => env.DB.raw.prepare(sql).get(...args)
const userRow = () => q('SELECT * FROM users WHERE chat_id = 4242')
const buttons = (call) => call.payload.reply_markup.inline_keyboard.flat()
const sentMessages = () => tgApi.calls.filter((c) => c.method === 'sendMessage')

test('migration 0002 keeps old favourites as tracked + favourite', () => {
  const d1 = makeD1({ upTo: 1 })
  d1.raw.exec("INSERT INTO favs (chat_id, sku, name, acked, last_alert_at, created_at) VALUES (1, 'S1', 'Whey', 1, 5, 9)")
  d1.migrate('0002_favs_vs_tracks.sql')
  assert.deepEqual({ ...d1.raw.prepare('SELECT chat_id, sku, name, acked, last_alert_at FROM tracks').get() },
    { chat_id: 1, sku: 'S1', name: 'Whey', acked: 1, last_alert_at: 5 })
  assert.deepEqual({ ...d1.raw.prepare('SELECT chat_id, sku, name FROM favs').get() }, { chat_id: 1, sku: 'S1', name: 'Whey' })
})

test('splitName separates title and pack for every naming style', () => {
  const cases = {
    'Amul Whey Protein, 32 g | Pack of 30 Sachets': ['Whey Protein', '30 × 32 g sachets'],
    'Amul Chocolate Whey Protein Gift Pack, 34 g | Pack of 10 sachets': ['Chocolate Whey Protein Gift Pack', '10 × 34 g sachets'],
    'Amul Kool Protein Milkshake | Arabica Coffee, 180 mL | Pack of 8': ['Kool Protein Milkshake · Arabica Coffee', '8 × 180 mL'],
    'Amul High Protein Cubes 190 g | Pack of 5': ['High Protein Cubes', '5 × 190 g'],
    'Amul High Protein Milk, 250 mL | Pack of 32': ['High Protein Milk', '32 × 250 mL'],
    'Amul Protein Bar': ['Protein Bar', ''],
    'Amul Paneer, 1 kg': ['Paneer', '1 kg']
  }
  for (const [name, [title, pack]] of Object.entries(cases)) assert.deepEqual(splitName(name), { title, pack }, name)
})

test('cron still checks one region when nobody tracks anything', async () => {
  const s = await sweep(env)
  assert.deepEqual(s.errors, [])
  assert.ok(s.regions.gujarat.products > 0)
})

test('full user flow against live Amul', async () => {
  // /start: welcome + 5-button bottom keyboard, then pincode prompt
  let calls = await step(msg('/start'))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].payload.reply_markup.keyboard.flat().map((k) => k.text),
    ['🥛 Products', '⭐ Favourites', '🔔 Tracking', '📍 Pincodes', '⚙️ Settings'])
  assert.ok(calls[1].payload.reply_markup.force_reply)

  await step(msg('hello'))
  assert.match(last().payload.text, /doesn't look like a pincode/)
  await step(msg('380015'))
  assert.equal(userRow().substore, 'gujarat')

  await step(msg('/setpincode 999999'))
  assert.match(last().payload.text, /doesn't deliver/)
  await step(msg('/cancel'))

  // Second pincode via buttons, switch back
  await step(msg('📍 Pincodes'))
  assert.match(last().payload.text, /Your pincodes/)
  await step(tap('PA'))
  assert.ok(last().payload.reply_markup.force_reply)
  await step(msg('411036'))
  assert.equal(userRow().substore, 'pune-br')
  await step(tap('PS:380015'))
  assert.equal(userRow().pincode, '380015')

  // Product list: one message, names are deep links, only a few buttons
  await step(msg('🥛 Products'))
  const list = last().payload
  assert.match(list.text, /✅ \d+ in stock · ❌ \d+ sold out/)
  assert.equal((list.text.match(/start=p_/g) ?? []).length, 10, '10 per page')
  assert.match(list.text, /<b>1\.<\/b> <a href=.*\n(✅ In stock|❌ Sold out|🔥 \d+ left) · .+ · ₹[\d,]+\n/)
  assert.ok(buttons(last()).some((k) => k.callback_data === 'L:a:1'), 'next page')
  assert.ok(buttons(last()).length <= 8, 'no button wall')
  await step(tap('L:a:1'))
  assert.match(last().payload.text, /<b>11\.<\/b>/)
  await step(tap('L:i:0'))
  assert.doesNotMatch(last().payload.text, /❌ Sold out ·/)
  const sku = last().payload.text.match(/start=p_([A-Za-z0-9_-]+)/)[1] // an in-stock product
  await step(tap('L:a:0:r'))
  assert.equal(toast(), '🔄 Updated')

  // Tap a name -> link sends "/start p_<sku>": bubble deleted, card sent
  calls = await step(msg(`/start p_${sku}`))
  assert.ok(calls.some((c) => c.method === 'deleteMessage'))
  const card = last()
  assert.match(card.payload.text, /In stock|Sold out/)
  assert.ok(card.payload.link_preview_options.url?.startsWith('https://shop.amul.com/'))
  assert.ok(buttons(card).some((k) => k.callback_data === `F+:${sku}:l`))
  assert.ok(buttons(card).some((k) => k.callback_data === `T+:${sku}:l`))

  // Favourite it (no tracking yet)
  await step(tap(`F+:${sku}:l`))
  assert.equal(toast(), '⭐ Added to favourites')
  assert.ok(buttons(last()).some((k) => k.callback_data === `F-:${sku}:l`))
  assert.equal(q('SELECT COUNT(*) n FROM tracks').n, 0)

  // Favourites: numbered list, tap number to track
  await step(msg('⭐ Favourites'))
  assert.match(last().payload.text, /<b>1\.<\/b> <a href=/)
  assert.deepEqual(buttons(last())[0], { text: '1 🔕', callback_data: `FT:${sku}` })
  await step(tap(`FT:${sku}`))
  assert.equal(q('SELECT COUNT(*) n FROM tracks WHERE sku = ?', sku).n, 1)
  assert.equal(buttons(last())[0].text, '1 🔔')

  // Tracking list
  await step(msg('🔔 Tracking'))
  assert.match(last().payload.text, /Tracking/)
  assert.deepEqual(buttons(last())[0], { text: '✖️ 1', callback_data: `TR:${sku}` })

  // Old keyboard label still works; settings
  await step(msg('🔔 Alerts'))
  assert.match(last().payload.text, /Settings/)
  await step(tap('AM:repeat'))
  assert.equal(userRow().mode, 'repeat')
  await step(tap('AP'))
  assert.equal(userRow().paused, 1)
  await step(tap('AP'))

  // ---- restock simulation ----
  tgApi.clear()
  let s = await sweep(env) // baseline, silent
  assert.deepEqual(s.errors, [])
  assert.equal(sentMessages().length, 0)
  env.DB.raw.prepare("UPDATE stock SET in_stock = 0 WHERE substore = 'gujarat' AND sku = ?").run(sku)
  tgApi.clear()
  s = await sweep(env)
  assert.equal(s.regions.gujarat.restocked, 1, `${sku} should be in stock live`)
  const alert = sentMessages()[0]
  assert.match(alert.payload.text, /Back in stock/)
  if (PRINT) console.log('ALERT:\n' + render(alert) + '\n')

  // /testalert sends the same message and changes no state
  const before = q('SELECT last_alert_at, acked FROM tracks WHERE sku = ?', sku)
  tgApi.clear()
  assert.equal((await testAlert(env, 4242)).sent, true)
  assert.equal(sentMessages()[0].payload.text, alert.payload.text)
  assert.deepEqual(q('SELECT last_alert_at, acked FROM tracks WHERE sku = ?', sku), before)
  assert.equal((await testAlert(env, 999)).sent, false)

  // No duplicate; reminder after 15 min; "Got it" stops reminders
  tgApi.clear()
  await sweep(env)
  assert.equal(sentMessages().length, 0)
  env.DB.raw.prepare('UPDATE tracks SET last_alert_at = ? WHERE sku = ?').run(Date.now() - 16 * 60_000, sku)
  tgApi.clear()
  await sweep(env)
  const reminder = sentMessages()[0]
  assert.match(reminder.payload.text, /Still in stock/)
  calls = await step(tap(`ACK:${sku}`, reminder.payload.reply_markup))
  const patched = calls.find((c) => c.method === 'editMessageReplyMarkup').payload.reply_markup
  assert.ok(!patched.inline_keyboard.flat().some((k) => k.callback_data?.startsWith('ACK:')))
  env.DB.raw.prepare('UPDATE tracks SET last_alert_at = ? WHERE sku = ?').run(Date.now() - 16 * 60_000, sku)
  tgApi.clear()
  await sweep(env)
  assert.equal(sentMessages().length, 0)

  // "Just once": tracking turns off, favourite stays
  await step(tap('AM:once'))
  env.DB.raw.prepare('UPDATE stock SET in_stock = 0 WHERE sku = ?').run(sku)
  tgApi.clear()
  await sweep(env)
  const onceAlert = sentMessages()[0]
  assert.match(onceAlert.payload.text, /tracking is now off/)
  assert.equal(q('SELECT COUNT(*) n FROM tracks').n, 0)
  assert.equal(q('SELECT COUNT(*) n FROM favs').n, 1)

  // "Track again" on the alert flips the button in place
  calls = await step(tap(`T+:${sku}:x`, onceAlert.payload.reply_markup))
  assert.equal(q('SELECT COUNT(*) n FROM tracks').n, 1)
  const flipped = calls.find((c) => c.method === 'editMessageReplyMarkup').payload.reply_markup
  assert.ok(flipped.inline_keyboard.flat().some((k) => k.callback_data === `T-:${sku}:x`))

  // Stop tracking from the tracking list
  await step(tap(`TR:${sku}`))
  assert.equal(q('SELECT COUNT(*) n FROM tracks').n, 0)
  assert.match(last().payload.text, /Not tracking anything/)

  // Outdated button -> menu
  await step(tap('ZZ:1'))
  assert.match(toast(), /outdated/)

  await step(msg('/status'))
  assert.match(last().payload.text, /Last check/)
  await step(tap('PD:380015'))
  assert.equal(userRow().pincode, '411036')

  env.ALLOWED_USERS = '1'
  await step(msg('/start', { id: 777, first_name: 'X' }))
  assert.match(last().payload.text, /private/)
})

test.after(() => tgApi.restore())
