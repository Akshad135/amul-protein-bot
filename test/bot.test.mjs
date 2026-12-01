import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeD1, fakeTelegram, msg, tap, render } from './harness.mjs'
import { handleUpdate } from '../src/bot.js'
import { sweep } from '../src/stock.js'

const env = { DB: makeD1(), BOT_TOKEN: 'x', CATEGORY: 'protein', REMIND_MINUTES: '15', ALLOWED_USERS: '' }
const tgApi = fakeTelegram()
const PRINT = process.env.PRINT === '1'
// Last message-producing call (taps also end with answerCallbackQuery).
const last = () => tgApi.calls.filter((c) => c.method !== 'answerCallbackQuery').at(-1)
const step = async (update) => {
  tgApi.clear()
  await handleUpdate(env, update)
  if (PRINT) console.log(tgApi.calls.map(render).join('\n') + '\n')
  return tgApi.calls
}
const userRow = () => env.DB.raw.prepare('SELECT * FROM users WHERE chat_id = 4242').get()
const markupOf = (call) => call.payload.reply_markup
const findBtn = (call, pred) => markupOf(call).inline_keyboard.flat().find(pred)

test('full user flow against live Amul', async () => {
  // /start without pincode: welcome + keyboard, then pincode prompt
  let calls = await step(msg('/start'))
  assert.equal(calls.length, 2)
  assert.ok(calls[0].payload.reply_markup.keyboard, 'persistent bottom keyboard')
  assert.ok(calls[1].payload.reply_markup.force_reply, 'asks for pincode')
  assert.equal(userRow().awaiting, 'pincode')

  // Garbage reply keeps waiting; real pincode resolves region
  calls = await step(msg('hello'))
  assert.match(last().payload.text, /doesn't look like a pincode/)
  calls = await step(msg('380015'))
  assert.match(last().payload.text, /380015.*Gujarat saved/)
  assert.equal(userRow().substore, 'gujarat')
  assert.equal(userRow().awaiting, null)

  // Unserved pincode
  calls = await step(msg('/setpincode 999999'))
  assert.match(last().payload.text, /doesn't deliver/)
  await step(msg('/cancel'))

  // Second pincode via the bottom-keyboard flow, then switch back
  await step(msg('📍 Pincodes'))
  assert.match(last().payload.text, /Your pincodes/)
  await step(tap('PA'))
  assert.ok(last().payload.reply_markup.force_reply)
  await step(msg('411036'))
  assert.equal(userRow().substore, 'pune-br')
  calls = await step(tap('PS:380015'))
  assert.equal(userRow().pincode, '380015')
  assert.match(last().payload.text, /✅ <b>380015<\/b> · Gujarat  <i>\(active\)<\/i>/)

  // Products list (bottom keyboard button)
  calls = await step(msg('🥛 Products'))
  const list = last()
  assert.match(list.payload.text, /Amul protein/)
  const productBtn = findBtn(list, (k) => k.callback_data?.startsWith('P:'))
  assert.ok(productBtn)
  const sku = productBtn.callback_data.split(':')[1]

  // Paging + filter
  await step(tap('L:1:a'))
  assert.equal(last().method, 'editMessageText')
  await step(tap('L:0:i'))

  // Product card -> favourite
  await step(tap(`P:${sku}:l0a`))
  assert.match(last().payload.text, /In stock|Sold out/)
  assert.ok(last().payload.link_preview_options.url?.startsWith('https://shop.amul.com/'))
  calls = await step(tap(`F+:${sku}:l0a`))
  assert.ok(calls.some((c) => c.method === 'answerCallbackQuery' && /Added/.test(c.payload.text)))
  assert.ok(findBtn(calls.find((c) => c.method === 'editMessageText'), (k) => k.callback_data === `F-:${sku}:l0a`))

  // Favourites view
  await step(msg('⭐ Favourites'))
  assert.match(last().payload.text, /Your favourites/)

  // Alerts: modes + pause
  await step(msg('🔔 Alerts'))
  await step(tap('AM:repeat'))
  assert.equal(userRow().mode, 'repeat')
  await step(tap('AP'))
  assert.equal(userRow().paused, 1)
  await step(tap('AP'))

  // ---- restock simulation ----
  // First sweep stores the baseline silently.
  tgApi.clear()
  let s = await sweep(env)
  assert.deepEqual(s.errors, [])
  assert.ok(s.regions.gujarat.products > 0)
  // Pretend the favourite was sold out last minute.
  env.DB.raw.prepare("UPDATE stock SET in_stock = 0 WHERE substore = 'gujarat' AND sku = ?").run(sku)
  const inStockNow = env.DB.raw.prepare('SELECT 1 FROM stock WHERE sku = ?').get(sku) // exists
  assert.ok(inStockNow)
  tgApi.clear()
  s = await sweep(env)
  const alerts = tgApi.calls.filter((c) => c.method === 'sendMessage')
  const isLiveInStock = s.regions.gujarat.restocked === 1
  if (isLiveInStock) {
    assert.equal(alerts.length, 1)
    assert.match(alerts[0].payload.text, /Back in stock/)
    if (PRINT) console.log('ALERT:\n' + render(alerts[0]) + '\n')
    // Same sweep again: no duplicate alert, and no reminder within 15 min.
    tgApi.clear()
    await sweep(env)
    assert.equal(tgApi.calls.filter((c) => c.method === 'sendMessage').length, 0)
    // 16 minutes later in "keep reminding" mode -> reminder
    env.DB.raw.prepare('UPDATE favs SET last_alert_at = ? WHERE sku = ?').run(Date.now() - 16 * 60_000, sku)
    tgApi.clear()
    await sweep(env)
    const reminders = tgApi.calls.filter((c) => c.method === 'sendMessage')
    assert.equal(reminders.length, 1)
    assert.match(reminders[0].payload.text, /Still in stock/)
    // "Got it" stops reminders and drops the button
    calls = await step(tap(`ACK:${sku}`, reminders[0].payload.reply_markup))
    const patched = calls.find((c) => c.method === 'editMessageReplyMarkup').payload.reply_markup
    assert.ok(!patched.inline_keyboard.flat().some((k) => k.callback_data?.startsWith('ACK:')))
    env.DB.raw.prepare('UPDATE favs SET last_alert_at = ? WHERE sku = ?').run(Date.now() - 16 * 60_000, sku)
    tgApi.clear()
    await sweep(env)
    assert.equal(tgApi.calls.filter((c) => c.method === 'sendMessage').length, 0)

    // "Just once" mode removes the favourite after alerting
    await step(tap('AM:once'))
    env.DB.raw.prepare("UPDATE stock SET in_stock = 0 WHERE sku = ?").run(sku)
    tgApi.clear()
    await sweep(env)
    assert.match(tgApi.calls.find((c) => c.method === 'sendMessage').payload.text, /One-time alert/)
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) n FROM favs').get().n, 0)
  } else {
    console.log(`note: ${sku} is sold out live, restock path not exercised`)
  }

  // Status + remove pincode falls back to the other saved one
  await step(msg('/status'))
  assert.match(last().payload.text, /Last check/)
  await step(tap('PD:380015'))
  assert.equal(userRow().pincode, '411036')

  // Private mode blocks strangers
  env.ALLOWED_USERS = '1'
  await step(msg('/start', { id: 777, first_name: 'X' }))
  assert.match(last().payload.text, /private/)
})

test.after(() => tgApi.restore())
