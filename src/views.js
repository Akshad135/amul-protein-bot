/**
 * Message renderers. Each returns a Telegram view:
 *   { text, reply_markup?, link_preview_options? }
 *
 * Callback data map (max 64 bytes):
 *   H                 home            L:<page>:<a|i>[:r]  product list (r = refresh)
 *   P:<sku>:<back>    product card    F+/F-:<sku>:<back>  add/remove favourite
 *   FL[:r]            favourites      PL / PA / PS:<pin> / PD:<pin>  list/add/select/delete pincodes
 *   AL / AM:<mode> / AP  alert settings   ACK:<sku>  stop reminders
 *   back token: "f" = favourites, "l<page><a|i>" = list page, "x" = alert message
 */
import { productUrl } from './amul.js'

export const MENU = {
  products: '🥛 Products',
  favs: '⭐ Favourites',
  pincodes: '📍 Pincodes',
  alerts: '🔔 Alerts'
}

export const MODES = {
  restock: { icon: '🔁', label: 'Every restock', help: 'One alert each time it comes back in stock.' },
  once: { icon: '1️⃣', label: 'Just once', help: 'One alert, then it leaves your favourites.' },
  repeat: { icon: '⏰', label: 'Keep reminding', help: 'Alert, then remind every {m} min while it stays in stock — until you tap “Got it”.' }
}

const PAGE_SIZE = 6
const NO_PREVIEW = { is_disabled: true }

const btn = (text, callback_data) => ({ text, callback_data })
const urlBtn = (text, url) => ({ text, url })
const inline = (rows) => ({ inline_keyboard: rows })

export const mainKeyboard = {
  keyboard: [
    [{ text: MENU.products }, { text: MENU.favs }],
    [{ text: MENU.pincodes }, { text: MENU.alerts }]
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'Tap a button below'
}

// ---------- formatting helpers ----------

export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** "pune-br" -> "Pune", "gujarat" -> "Gujarat" */
export const region = (substore) =>
  String(substore ?? '')
    .replace(/-br$/i, '')
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ')

/** "Amul Kool Protein Milkshake | Vanilla, 180 mL | Pack of 8" -> "Kool Protein Milkshake · Vanilla, 180 mL × 8" */
export const shortName = (name) =>
  String(name)
    .replace(/^Amul\s+/i, '')
    .replace(/\s*\|\s*Pack of (\d+)(\s+\w+)?\s*$/i, ' × $1')
    .replace(/\s*\|\s*/g, ' · ')

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`

const priceText = (p) =>
  p.mrp > p.price
    ? `${rupees(p.price)} <s>${rupees(p.mrp)}</s> (${Math.round((1 - p.price / p.mrp) * 100)}% off)`
    : rupees(p.price)

const stockLine = (p) => (p.inStock ? `${p.units} left` : 'sold out')

const place = (user) => `${esc(user.pincode)} · ${esc(region(user.substore))}`

const clock = (ms) =>
  new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true
  }).format(new Date(ms))

const modeHelp = (mode, env) => MODES[mode].help.replace('{m}', Number(env?.REMIND_MINUTES) || 15)

const sortProducts = (products, favs) =>
  [...products].sort(
    (a, b) =>
      b.inStock - a.inStock ||
      favs.has(b.sku) - favs.has(a.sku) ||
      a.name.localeCompare(b.name)
  )

// ---------- views ----------

export function homeView(user, favCount) {
  const mode = MODES[user.mode] ?? MODES.restock
  const lines = [
    '🥛 <b>Amul Protein Watch</b>',
    '',
    `Hey ${esc(user.first_name || 'there')}! I watch Amul's protein range and ping you the moment something you ⭐ is back in stock.`,
    '',
    `📍 Pincode: ${user.pincode ? `<b>${place(user)}</b>` : '<i>not set</i>'}`,
    `⭐ Favourites: <b>${favCount}</b>`,
    `🔔 Alerts: <b>${mode.icon} ${mode.label}</b>${user.paused ? ' · ⏸ paused' : ''}`
  ]
  return {
    text: lines.join('\n'),
    link_preview_options: NO_PREVIEW,
    reply_markup: inline([
      [btn('🥛 Browse products', 'L:0:a'), btn('⭐ Favourites', 'FL')],
      [btn('📍 Pincodes', 'PL'), btn('🔔 Alerts', 'AL')]
    ])
  }
}

export const welcomeView = (user) => ({
  text:
    `👋 <b>Welcome${user.first_name ? `, ${esc(user.first_name)}` : ''}!</b>\n\n` +
    'Use the buttons at the bottom of the chat to get around — no commands to type.',
  reply_markup: mainKeyboard
})

export const askPincodeView = () => ({
  text:
    '📮 <b>Send me your 6-digit pincode</b>\n\n' +
    'Just type the number, e.g. <code>380015</code>.\n<i>/cancel to stop.</i>',
  reply_markup: { force_reply: true, input_field_placeholder: 'e.g. 380015' }
})

export const badPincodeView = () => ({
  text: '🤔 That doesn\'t look like a pincode. Send 6 digits, e.g. <code>380015</code> — or /cancel.'
})

export const notServedView = (pincode) => ({
  text: `😕 Amul doesn't deliver to <b>${esc(pincode)}</b> yet.\n\nSend another pincode, or /cancel.`
})

export const pincodeSavedView = (pincode, substore) => ({
  text:
    `✅ <b>${esc(pincode)}</b> · ${esc(region(substore))} saved and set as active.\n\n` +
    'Stock and alerts now follow this pincode.',
  reply_markup: inline([
    [btn('🥛 Browse products', 'L:0:a'), btn('⭐ Favourites', 'FL')],
    [btn('📍 Manage pincodes', 'PL')]
  ])
})

export const needPincodeView = () => ({
  text: '📍 <b>Set a pincode first</b>\n\nStock depends on where you are. Tap below and send your pincode.',
  reply_markup: inline([[btn('➕ Add pincode', 'PA')]])
})

export function productsView(user, products, favs, { page = 0, filter = 'a', at = Date.now() } = {}) {
  const inCount = products.filter((p) => p.inStock).length
  let list = sortProducts(products, favs)
  if (filter === 'i') list = list.filter((p) => p.inStock)
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE))
  page = Math.min(Math.max(0, page), pages - 1)
  const slice = list.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  const back = `l${page}${filter}`

  const lines = [
    `🥛 <b>Amul protein</b> · 📍 ${place(user)}`,
    `✅ <b>${inCount}</b> in stock · ❌ <b>${products.length - inCount}</b> sold out`,
    ''
  ]
  if (!slice.length) lines.push('<i>Nothing in stock right now — ⭐ something and I\'ll tell you when it\'s back.</i>')
  for (const p of slice) {
    lines.push(
      `${p.inStock ? '✅' : '❌'} <b>${esc(shortName(p.name))}</b>${favs.has(p.sku) ? ' ⭐' : ''}`,
      `      ${priceText(p)} · ${stockLine(p)}`
    )
  }
  lines.push('', `<i>Updated ${clock(at)} · tap a product for details</i>`)

  const rows = slice.map((p) => [
    btn(`${p.inStock ? '✅' : '❌'} ${favs.has(p.sku) ? '⭐ ' : ''}${shortName(p.name)}`, `P:${p.sku}:${back}`)
  ])
  if (pages > 1) {
    rows.push([
      btn(page > 0 ? '◀️ Prev' : '·', page > 0 ? `L:${page - 1}:${filter}` : 'noop'),
      btn(`${page + 1} / ${pages}`, 'noop'),
      btn(page < pages - 1 ? 'Next ▶️' : '·', page < pages - 1 ? `L:${page + 1}:${filter}` : 'noop')
    ])
  }
  rows.push([
    btn(filter === 'a' ? '● All' : '○ All', 'L:0:a'),
    btn(filter === 'i' ? '● In stock only' : '○ In stock only', 'L:0:i')
  ])
  rows.push([btn('🔄 Refresh', `L:${page}:${filter}:r`), btn('🏠 Menu', 'H')])
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

export function productView(user, p, isFav, back) {
  const lines = [
    `<b>${esc(p.name)}</b>`,
    '',
    p.inStock ? `✅ <b>In stock</b> · ${p.units} left` : '❌ <b>Sold out</b>',
    `💰 ${priceText(p)}`,
    `📍 ${place(user)}`
  ]
  if (p.maxBuy) lines.push(`🛒 Max ${p.maxBuy} per order`)
  if (p.benefits.length) lines.push('', ...p.benefits.map((b) => `• ${esc(b)}`))
  lines.push(
    '',
    isFav
      ? p.inStock
        ? '⭐ <b>In your favourites.</b>'
        : '⭐ <b>In your favourites</b> — I\'ll ping you when it\'s back.'
      : '<i>Tap ⭐ to get an alert when this is back in stock.</i>'
  )
  const backData = back === 'f' ? 'FL' : `L:${back.slice(1, -1)}:${back.slice(-1)}`
  return {
    text: lines.join('\n'),
    link_preview_options: p.image
      ? { url: p.image, prefer_large_media: true, show_above_text: true }
      : NO_PREVIEW,
    reply_markup: inline([
      [isFav ? btn('💔 Remove from favourites', `F-:${p.sku}:${back}`) : btn('⭐ Add to favourites', `F+:${p.sku}:${back}`)],
      [urlBtn(p.inStock ? '🛒 Buy on Amul' : '🔗 View on Amul', productUrl(p.alias))],
      [btn('⬅️ Back', backData), btn('🏠 Menu', 'H')]
    ])
  }
}

export function favsView(user, favs, products, at = Date.now()) {
  const mode = MODES[user.mode] ?? MODES.restock
  const bySku = new Map(products.map((p) => [p.sku, p]))
  const lines = [`⭐ <b>Your favourites</b> · 📍 ${place(user)}`, '']
  const rows = []

  if (!favs.length) {
    lines.push('No favourites yet.', '', 'Browse products and tap ⭐ on the ones you want — I\'ll alert you when they\'re back.')
    rows.push([btn('🥛 Browse products', 'L:0:a')])
  }
  for (const f of favs) {
    const p = bySku.get(f.sku)
    if (p) {
      lines.push(`${p.inStock ? '✅' : '❌'} <b>${esc(shortName(p.name))}</b>`, `      ${priceText(p)} · ${stockLine(p)}`)
      rows.push([btn(`${p.inStock ? '✅' : '❌'} ${shortName(p.name)}`, `P:${f.sku}:f`)])
    } else {
      lines.push(`❔ <b>${esc(shortName(f.name ?? f.sku))}</b>`, '      not sold in this region')
      rows.push([btn(`❔ ${shortName(f.name ?? f.sku)} — remove`, `F-:${f.sku}:f`)])
    }
  }
  if (favs.length) {
    lines.push('', `🔔 ${mode.icon} ${mode.label}${user.paused ? ' · ⏸ <b>paused</b>' : ''}`, `<i>Updated ${clock(at)}</i>`)
    rows.push([btn('🔄 Refresh', 'FL:r'), btn('➕ Add more', 'L:0:a')])
  }
  rows.push([btn('🏠 Menu', 'H')])
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

export function pincodesView(user, pins) {
  const lines = ['📍 <b>Your pincodes</b>', '']
  const rows = []
  if (!pins.length) lines.push('No pincode saved yet. Tap <b>➕ Add pincode</b>.')
  for (const { pincode, substore } of pins) {
    const active = pincode === user.pincode
    lines.push(`${active ? '✅' : '▫️'} <b>${esc(pincode)}</b> · ${esc(region(substore))}${active ? '  <i>(active)</i>' : ''}`)
    rows.push([
      btn(`${active ? '✅ ' : ''}${pincode} · ${region(substore)}`, `PS:${pincode}`),
      btn('🗑', `PD:${pincode}`)
    ])
  }
  if (pins.length) lines.push('', 'Stock and alerts follow your <b>active</b> pincode. Tap one to switch.')
  rows.push([btn('➕ Add pincode', 'PA')], [btn('🏠 Menu', 'H')])
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

export function alertsView(user, env) {
  const lines = ['🔔 <b>Alert settings</b>', '', 'How should I ping you when a favourite is back?', '']
  for (const [key, m] of Object.entries(MODES)) {
    lines.push(`${m.icon} <b>${m.label}</b>${user.mode === key ? '  ✅' : ''}`, `      <i>${esc(modeHelp(key, env))}</i>`)
  }
  lines.push('', user.paused ? 'Status: ⏸ <b>Paused</b> — no alerts until you resume.' : 'Status: 🟢 <b>On</b>')
  const rows = Object.entries(MODES).map(([key, m]) => [
    btn(`${user.mode === key ? '✅ ' : ''}${m.icon} ${m.label}`, `AM:${key}`)
  ])
  rows.push([btn(user.paused ? '▶️ Resume alerts' : '⏸ Pause alerts', 'AP')], [btn('🏠 Menu', 'H')])
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

/** Buttons under an alert message; `isFav` decides "stop watching" vs "watch again". */
export function alertButtons(p, { mode, isFav, acked = false }) {
  const rows = [[urlBtn('🛒 Buy now', productUrl(p.alias))]]
  if (mode === 'repeat' && isFav && !acked) rows.push([btn('✅ Got it — stop reminders', `ACK:${p.sku}`)])
  rows.push([isFav ? btn('💔 Stop watching', `F-:${p.sku}:x`) : btn('⭐ Watch again', `F+:${p.sku}:x`)])
  return inline(rows)
}

export function alertView(p, w, kind, env) {
  const lines = [
    kind === 'restock' ? '🚨 <b>Back in stock!</b>' : '⏰ <b>Still in stock</b>',
    '',
    `<b>${esc(p.name)}</b>`,
    `💰 ${priceText(p)} · ${p.units} left`,
    `📍 ${place(w)}`,
    ''
  ]
  if (w.mode === 'once') lines.push('<i>One-time alert — removed from your favourites.</i>')
  else if (w.mode === 'repeat') lines.push(`<i>I'll remind you every ${Number(env?.REMIND_MINUTES) || 15} min until you tap “Got it”.</i>`)
  else lines.push('⚡ <i>These sell out fast!</i>')
  return {
    text: lines.join('\n'),
    link_preview_options: p.image ? { url: p.image, prefer_large_media: true, show_above_text: true } : NO_PREVIEW,
    reply_markup: alertButtons(p, { mode: w.mode, isFav: w.mode !== 'once' })
  }
}

export function helpView(env) {
  return {
    text: [
      'ℹ️ <b>How it works</b>',
      '',
      '1. 📍 Save your pincode — Amul stock is per region.',
      '2. 🥛 Browse products and tap ⭐ on what you want.',
      '3. 🔔 I check every minute and message you when a ⭐ item is back.',
      '',
      '<b>Alert modes</b>',
      ...Object.entries(MODES).map(([k, m]) => `${m.icon} <b>${m.label}</b> — ${esc(modeHelp(k, env))}`),
      '',
      '<b>Commands</b> (or just use the buttons)',
      '/products · /favourites · /setpincode · /pincodes · /alerts · /status'
    ].join('\n'),
    link_preview_options: NO_PREVIEW,
    reply_markup: mainKeyboard
  }
}

export function statusView(user, sweep) {
  const lines = ['🩺 <b>Status</b>', '']
  if (!sweep) lines.push('No stock check has run yet.')
  else {
    const mins = Math.round((Date.now() - sweep.at) / 60_000)
    lines.push(`Last check: <b>${clock(sweep.at)}</b> (${mins < 1 ? 'just now' : `${mins} min ago`})`)
    for (const [sub, r] of Object.entries(sweep.regions ?? {})) {
      lines.push(`✅ ${esc(region(sub))}: ${r.products} products checked`)
    }
    for (const e of sweep.errors ?? []) lines.push(`⚠️ ${esc(e)}`)
    if (!Object.keys(sweep.regions ?? {}).length && !(sweep.errors ?? []).length) {
      lines.push('<i>No one is watching anything yet.</i>')
    }
  }
  lines.push('', `📍 You: ${user.pincode ? place(user) : 'no pincode'}${user.paused ? ' · ⏸ alerts paused' : ''}`)
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW }
}
