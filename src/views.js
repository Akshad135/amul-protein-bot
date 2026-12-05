/**
 * Message renderers. Each returns a Telegram view:
 *   { text, reply_markup?, link_preview_options? }
 *
 * Product names in lists are t.me deep links (?start=p_<sku>): tapping one
 * opens that product's card, so lists need no wall of buttons.
 *
 * Callback data map (max 64 bytes):
 *   H                    home
 *   L:<a|i>[:<page>[:r]] product list (a = all, i = in stock only, r = refresh)
 *   P:<sku>:<back>       product card
 *   F+ / F-:<sku>:<back> favourite / unfavourite (from a card)
 *   T+ / T-:<sku>:<back> track / untrack (from a card or alert)
 *   FL[:r] / FT:<sku>    favourites list / toggle tracking from it
 *   TL[:r] / TR:<sku>    tracking list / stop tracking from it
 *   ACK:<sku>            "got it", stop reminders
 *   PL / PA / PS:<pin> / PD:<pin>  pincodes list / add / select / delete
 *   AL / AM:<mode> / AP  settings / alert mode / pause
 *   back token: l = product list, f = favourites, t = tracking, x = alert message
 */
import { productUrl } from './amul.js'

export const MENU = {
  products: '🥛 Products',
  favs: '⭐ Favourites',
  tracking: '🔔 Tracking',
  pincodes: '📍 Pincodes',
  settings: '⚙️ Settings'
}
/** Labels from older keyboards still on people's phones. */
export const LEGACY_MENU = { '🔔 Alerts': 'settings' }

export const MODES = {
  restock: { icon: '🔁', label: 'Every restock', help: 'One alert each time it comes back in stock.' },
  once: { icon: '1️⃣', label: 'Just once', help: 'One alert, then tracking turns off for that product.' },
  repeat: { icon: '⏰', label: 'Keep reminding', help: 'Alert, then remind every {m} min while it stays in stock — until you tap “Got it”.' }
}

const NO_PREVIEW = { is_disabled: true }
const GRID_COLS = 5
const PAGE_SIZE = 10
const LOW_STOCK = 50

const btn = (text, callback_data) => ({ text, callback_data })
const urlBtn = (text, url) => ({ text, url })
const inline = (rows) => ({ inline_keyboard: rows })
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n))

export const mainKeyboard = {
  keyboard: [
    [{ text: MENU.products }, { text: MENU.favs }, { text: MENU.tracking }],
    [{ text: MENU.pincodes }, { text: MENU.settings }]
  ],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'Tap a button below'
}

// ---------- formatting helpers ----------

export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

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

const UNITS = { g: 'g', kg: 'kg', ml: 'mL', l: 'L' }

/**
 * Split Amul's product name into a title and a pack description:
 *   "Amul Kool Protein Milkshake | Vanilla, 180 mL | Pack of 8"
 *     -> { title: "Kool Protein Milkshake · Vanilla", pack: "8 × 180 mL" }
 *   "Amul Whey Protein, 32 g | Pack of 30 Sachets"
 *     -> { title: "Whey Protein", pack: "30 × 32 g sachets" }
 */
export function splitName(name) {
  let rest = String(name).replace(/^Amul\s+/i, '').trim()
  let count = null
  let packUnit = ''
  const pack = rest.match(/\s*\|\s*Pack of (\d+)(?:\s+([A-Za-z]+))?\s*$/i)
  if (pack) {
    count = pack[1]
    packUnit = (pack[2] ?? '').toLowerCase()
    rest = rest.slice(0, pack.index)
  }
  let size = null
  const sz = rest.match(/,?\s*(\d+(?:\.\d+)?)\s*(kg|g|ml|l)\s*$/i)
  if (sz) {
    size = `${sz[1]} ${UNITS[sz[2].toLowerCase()]}`
    rest = rest.slice(0, sz.index)
  }
  const title = rest.replace(/\s*\|\s*/g, ' · ').replace(/[,\s]+$/, '').trim()
  const amount = count && size ? `${count} × ${size}` : count ? `Pack of ${count}` : size
  return { title: title || String(name), pack: [amount, packUnit].filter(Boolean).join(' ') }
}

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`

const priceText = (p) =>
  p.mrp > p.price
    ? `${rupees(p.price)} <s>${rupees(p.mrp)}</s> (${Math.round((1 - p.price / p.mrp) * 100)}% off)`
    : rupees(p.price)

const stockBadge = (p) =>
  !p.inStock ? '❌ Sold out' : p.units <= LOW_STOCK ? `🔥 ${p.units} left` : '✅ In stock'

const place = (user) => `${esc(user.pincode)}, ${esc(region(user.substore))}`

const clock = (ms) =>
  new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true
  }).format(new Date(ms))

const modeHelp = (mode, env) => MODES[mode].help.replace('{m}', Number(env?.REMIND_MINUTES) || 15)

/** Product name as a tap-to-open link (plain bold text if the bot username is unknown). */
export function nameLink(env, p, text = shortName(p.name)) {
  if (!env?.BOT_USERNAME) return `<b>${esc(text)}</b>`
  return `<a href="https://t.me/${esc(env.BOT_USERNAME)}?start=p_${esc(p.sku)}">${esc(text)}</a>`
}

const marksFor = (sku, marks) => `${marks.favs.has(sku) ? ' ⭐' : ''}${marks.tracks.has(sku) ? ' 🔔' : ''}`
const NO_MARKS = { favs: new Set(), tracks: new Set() }

/**
 * Two-line list entry:
 *   3. Whey Protein ⭐
 *   ✅ In stock · 30 × 32 g · ₹2,400
 * No leading spaces: Telegram has no hanging indent, so wrapped text always
 * restarts at the left edge. Lines stay short and start with the status icon,
 * which gives a clean left column on any screen width.
 */
function itemLines(env, p, n, marks = NO_MARKS) {
  const { title, pack } = splitName(p.name)
  const amount = pack.replace(/ (sachets?|pieces?|pcs|bottles?|packs?)$/i, '')
  return [
    `<b>${n}.</b> ${nameLink(env, p, title)}${marksFor(p.sku, marks)}`,
    [stockBadge(p), esc(amount), rupees(p.price)].filter(Boolean).join(' · ')
  ]
}

// ---------- views ----------

export function homeView(user, counts) {
  const mode = MODES[user.mode] ?? MODES.restock
  const lines = [
    '🥛 <b>Amul Protein Watch</b>',
    '',
    `Hey ${esc(user.first_name || 'there')}! I watch Amul's protein range and message you the moment something you track is back in stock.`,
    '',
    `📍 Pincode: ${user.pincode ? `<b>${place(user)}</b>` : '<i>not set</i>'}`,
    `⭐ Favourites: <b>${counts.favs}</b>`,
    `🔔 Tracking: <b>${counts.tracks}</b>`,
    `⚙️ Alerts: <b>${mode.icon} ${mode.label}</b>${user.paused ? ' · ⏸ paused' : ''}`
  ]
  return {
    text: lines.join('\n'),
    link_preview_options: NO_PREVIEW,
    reply_markup: inline([
      [btn('🥛 Products', 'L:a'), btn('⭐ Favourites', 'FL'), btn('🔔 Tracking', 'TL')],
      [btn('📍 Pincodes', 'PL'), btn('⚙️ Settings', 'AL')]
    ])
  }
}

export const welcomeView = (user) => ({
  text:
    `👋 <b>Welcome${user.first_name ? `, ${esc(user.first_name)}` : ''}!</b>\n\n` +
    '🥛 <b>Products</b> — everything for your pincode; tap a name to open it\n' +
    '⭐ <b>Favourites</b> — your shortlist, one tap to track\n' +
    '🔔 <b>Tracking</b> — I alert you when these are back in stock\n\n' +
    'Use the buttons at the bottom — no commands to type.',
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
    `✅ <b>${esc(pincode)}</b>, ${esc(region(substore))} saved and set as active.\n\n` +
    'Stock and alerts now follow this pincode.',
  reply_markup: inline([
    [btn('🥛 Products', 'L:a'), btn('⭐ Favourites', 'FL')],
    [btn('📍 Manage pincodes', 'PL')]
  ])
})

export const needPincodeView = () => ({
  text: '📍 <b>Set a pincode first</b>\n\nStock depends on where you are. Tap below and send your pincode.',
  reply_markup: inline([[btn('➕ Add pincode', 'PA')]])
})

/** Paged A–Z list, 10 per page; names are tap-to-open links. */
export function productsView(env, user, products, marks, { filter = 'a', page = 0, at = Date.now() } = {}) {
  const sorted = [...products].sort(
    (a, b) => splitName(a.name).title.localeCompare(splitName(b.name).title) || a.price - b.price
  )
  const list = filter === 'i' ? sorted.filter((p) => p.inStock) : sorted
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE))
  page = Math.min(Math.max(0, page), pages - 1)
  const slice = list.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
  const inCount = products.filter((p) => p.inStock).length

  const lines = [
    `🥛 <b>Amul Protein</b>${filter === 'i' ? ' · <i>in stock only</i>' : ''}`,
    `📍 ${place(user)}`,
    `✅ ${inCount} in stock · ❌ ${products.length - inCount} sold out`,
    ''
  ]
  if (!slice.length) lines.push('<i>Nothing in stock right now — 🔔 track something and I\'ll tell you when it\'s back.</i>', '')
  slice.forEach((p, i) => lines.push(...itemLines(env, p, page * PAGE_SIZE + i + 1, marks), ''))
  lines.push('<i>Tap a name to open it</i>')
  if (slice.some((p) => marks.favs.has(p.sku) || marks.tracks.has(p.sku))) lines.push('<i>⭐ favourite · 🔔 tracking</i>')
  lines.push(`<i>Updated ${clock(at)}</i>`)

  const rows = []
  if (pages > 1) {
    rows.push([
      page > 0 ? btn('◀️ Prev', `L:${filter}:${page - 1}`) : btn('·', 'noop'),
      btn(`${page + 1} / ${pages}`, 'noop'),
      page < pages - 1 ? btn('Next ▶️', `L:${filter}:${page + 1}`) : btn('·', 'noop')
    ])
  }
  rows.push([
    btn('🔄 Refresh', `L:${filter}:${page}:r`),
    filter === 'i' ? btn('📋 Show all', 'L:a:0') : btn('✅ In stock only', 'L:i:0')
  ])
  rows.push([btn('⭐ Favourites', 'FL'), btn('🔔 Tracking', 'TL'), btn('🏠', 'H')])
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

const BACK = {
  l: ['⬅️ All products', 'L:a'],
  f: ['⬅️ Favourites', 'FL'],
  t: ['⬅️ Tracking', 'TL']
}

export function productView(env, user, p, { fav, track }, back = 'l') {
  const { title, pack } = splitName(p.name)
  const lines = [
    `<b>${esc(title)}</b>`,
    `<i>${esc(pack)}</i>`,
    '',
    p.inStock ? `✅ <b>In stock</b> · ${p.units} left` : '❌ <b>Sold out</b>',
    `💰 ${priceText(p)}`,
    `📍 ${place(user)}`
  ]
  if (p.maxBuy) lines.push(`🛒 Max ${p.maxBuy} per order`)
  if (p.benefits.length) lines.push('', ...p.benefits.map((b) => `• ${esc(b)}`))
  lines.push('')
  if (fav) lines.push('⭐ In your favourites')
  if (track) lines.push(p.inStock ? '🔔 <b>Tracking</b> — I\'ll alert you if it sells out and comes back.' : '🔔 <b>Tracking</b> — I\'ll alert you when it\'s back.')
  else lines.push(`<i>Tap 🔔 Track to get an alert when it's ${p.inStock ? 'restocked' : 'back in stock'}.</i>`)

  const [backText, backData] = BACK[back] ?? BACK.l
  return {
    text: lines.join('\n'),
    link_preview_options: p.image
      ? { url: p.image, prefer_large_media: true, show_above_text: true }
      : NO_PREVIEW,
    reply_markup: inline([
      [
        fav ? btn('✖️ Unfavourite', `F-:${p.sku}:${back}`) : btn('⭐ Favourite', `F+:${p.sku}:${back}`),
        track ? btn('🔕 Stop tracking', `T-:${p.sku}:${back}`) : btn('🔔 Track', `T+:${p.sku}:${back}`)
      ],
      [urlBtn(p.inStock ? '🛒 Buy on Amul' : '🔗 View on Amul', productUrl(p.alias))],
      [btn(backText, backData), btn('🏠', 'H')]
    ])
  }
}

/** Numbered list shared by Favourites and Tracking. */
function numbered(env, items, bySku, marks) {
  const lines = []
  items.forEach((it, i) => {
    const p = bySku.get(it.sku)
    if (p) lines.push(...itemLines(env, p, i + 1, marks), '')
    else lines.push(`<b>${i + 1}.</b> ${esc(splitName(it.name ?? it.sku).title)}`, '❔ <i>Not sold in this region</i>', '')
  })
  return lines
}

export function favsView(env, user, favs, products, tracks, at = Date.now()) {
  const bySku = new Map(products.map((p) => [p.sku, p]))
  const lines = [`⭐ <b>Favourites</b> · 📍 ${place(user)}`, '']
  const rows = []
  if (!favs.length) {
    lines.push(
      'No favourites yet.',
      '',
      'Open any product (tap its name in 🥛 Products) and tap <b>⭐ Favourite</b>. ' +
        'Favourites are your shortlist — track or untrack them here in one tap.'
    )
    rows.push([btn('🥛 Products', 'L:a'), btn('🏠', 'H')])
  } else {
    lines.push(...numbered(env, favs, bySku, { favs: new Set(), tracks }))
    lines.push('<i>Tap a number below to turn tracking on 🔔 / off 🔕.</i>', `<i>Updated ${clock(at)}</i>`)
    rows.push(...chunk(favs.map((f, i) => btn(`${i + 1} ${tracks.has(f.sku) ? '🔔' : '🔕'}`, `FT:${f.sku}`)), GRID_COLS))
    rows.push([btn('🔄 Refresh', 'FL:r'), btn('🔔 Tracking', 'TL'), btn('🏠', 'H')])
  }
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

export function trackingView(env, user, tracks, products, at = Date.now()) {
  const mode = MODES[user.mode] ?? MODES.restock
  const bySku = new Map(products.map((p) => [p.sku, p]))
  const lines = [`🔔 <b>Tracking</b> · 📍 ${place(user)}`, '']
  const rows = []
  if (!tracks.length) {
    lines.push(
      'Not tracking anything yet.',
      '',
      'Open a product and tap <b>🔔 Track</b>, or tap a number in ⭐ Favourites.'
    )
    rows.push([btn('🥛 Products', 'L:a'), btn('⭐ Favourites', 'FL'), btn('🏠', 'H')])
  } else {
    lines.push(...numbered(env, tracks, bySku))
    lines.push(
      user.paused
        ? '⏸ <b>Alerts are paused</b> — resume in ⚙️ Settings.'
        : `I'll message you when these come back · ${mode.icon} ${mode.label}`,
      '<i>Tap a number below to stop tracking it.</i>',
      `<i>Updated ${clock(at)}</i>`
    )
    rows.push(...chunk(tracks.map((t, i) => btn(`✖️ ${i + 1}`, `TR:${t.sku}`)), GRID_COLS))
    rows.push([btn('🔄 Refresh', 'TL:r'), btn('⚙️ Settings', 'AL'), btn('🏠', 'H')])
  }
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

export function pincodesView(user, pins) {
  const lines = ['📍 <b>Your pincodes</b>', '']
  const rows = []
  if (!pins.length) lines.push('No pincode saved yet. Tap <b>➕ Add pincode</b>.')
  for (const { pincode, substore } of pins) {
    const active = pincode === user.pincode
    lines.push(`${active ? '✅' : '▫️'} <b>${esc(pincode)}</b>, ${esc(region(substore))}${active ? '  <i>(active)</i>' : ''}`)
    rows.push([
      btn(`${active ? '✅ ' : ''}${pincode}, ${region(substore)}`, `PS:${pincode}`),
      btn('🗑', `PD:${pincode}`)
    ])
  }
  if (pins.length) lines.push('', 'Stock and alerts follow your <b>active</b> pincode. Tap one to switch.')
  rows.push([btn('➕ Add pincode', 'PA'), btn('🏠', 'H')])
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

export function settingsView(user, env) {
  const lines = ['⚙️ <b>Settings</b>', '', 'How should I alert you when a tracked product is back?', '']
  for (const [key, m] of Object.entries(MODES)) {
    lines.push(`${m.icon} <b>${m.label}</b>${user.mode === key ? '  ✅' : ''}`, `      <i>${esc(modeHelp(key, env))}</i>`)
  }
  lines.push('', user.paused ? 'Alerts: ⏸ <b>Paused</b> — nothing until you resume.' : 'Alerts: 🟢 <b>On</b>')
  const rows = Object.entries(MODES).map(([key, m]) => [
    btn(`${user.mode === key ? '✅ ' : ''}${m.icon} ${m.label}`, `AM:${key}`)
  ])
  rows.push([btn(user.paused ? '▶️ Resume alerts' : '⏸ Pause alerts', 'AP'), btn('🏠', 'H')])
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW, reply_markup: inline(rows) }
}

/** Buttons under an alert message. */
export function alertButtons(p, { mode, tracking }) {
  const rows = [[urlBtn('🛒 Buy now', productUrl(p.alias))]]
  if (mode === 'repeat' && tracking) rows.push([btn('✅ Got it — stop reminders', `ACK:${p.sku}`)])
  rows.push([tracking ? btn('🔕 Stop tracking', `T-:${p.sku}:x`) : btn('🔔 Track again', `T+:${p.sku}:x`)])
  return inline(rows)
}

export function alertView(p, w, kind, env) {
  const lines = [
    kind === 'restock' ? '🚨 <b>Back in stock!</b>' : '⏰ <b>Still in stock</b>',
    '',
    `<b>${esc(splitName(p.name).title)}</b>`,
    `<i>${esc(splitName(p.name).pack)}</i>`,
    `💰 ${priceText(p)}`,
    ...(p.units > 0 ? [`📦 ${p.units} in stock`] : []),
    `📍 ${place(w)}`,
    ''
  ]
  if (w.mode === 'once') lines.push('<i>One-time alert — tracking is now off for this product.</i>')
  else if (w.mode === 'repeat') lines.push(`<i>I'll remind you every ${Number(env?.REMIND_MINUTES) || 15} min until you tap “Got it”.</i>`)
  else lines.push('⚡ <i>These sell out fast!</i>')
  return {
    text: lines.join('\n'),
    link_preview_options: p.image ? { url: p.image, prefer_large_media: true, show_above_text: true } : NO_PREVIEW,
    reply_markup: alertButtons(p, { mode: w.mode, tracking: w.mode !== 'once' })
  }
}

export function helpView(env) {
  return {
    text: [
      'ℹ️ <b>How it works</b>',
      '',
      '1. 📍 Save your pincode — Amul stock is per region.',
      '2. 🥛 Open Products and tap any name to see it.',
      '3. ⭐ <b>Favourite</b> it to keep it on your shortlist.',
      '4. 🔔 <b>Track</b> it to get a message when it\'s back in stock (I check every minute).',
      '',
      '<b>Alert modes</b> (⚙️ Settings)',
      ...Object.entries(MODES).map(([k, m]) => `${m.icon} <b>${m.label}</b> — ${esc(modeHelp(k, env))}`),
      '',
      '<b>Commands</b> (or just use the buttons)',
      '/products · /favourites · /tracking · /setpincode · /pincodes · /settings · /status'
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
      lines.push('<i>No one is tracking anything yet.</i>')
    }
  }
  lines.push('', `📍 You: ${user.pincode ? place(user) : 'no pincode'}${user.paused ? ' · ⏸ alerts paused' : ''}`)
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW }
}

/** Admin message: Amul checks broke, are still broken, or recovered. */
export function healthView(kind, { errors = [], fails = 0, since }, now = Date.now()) {
  const mins = Math.max(1, Math.round((now - since) / 60_000))
  const dur = mins < 120 ? `${mins} min` : `${Math.round(mins / 60)} h`
  const lines = {
    down: ['🔴 <b>Amul checks are failing</b>', '', `${fails} checks in a row failed (since ${clock(since)}). No alerts go out until this is fixed.`],
    still: ['🔴 <b>Amul checks still failing</b>', '', `Down for ${dur} (since ${clock(since)}).`],
    up: ['🟢 <b>Amul checks recovered</b>', '', `Back to normal after ${dur}.`]
  }[kind]
  if (kind !== 'up') {
    lines.push('', '<b>Errors:</b>', ...errors.slice(0, 5).map((e) => `<code>${esc(e)}</code>`))
    lines.push('', '<i>Likely cause: Amul changed its site/API. Check <code>src/amul.js</code> and <code>pnpm tail</code>.</i>')
  }
  return { text: lines.join('\n'), link_preview_options: NO_PREVIEW }
}
