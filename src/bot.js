/** Telegram update routing: messages (commands, menu buttons, pincode replies, deep links) and button taps. */
import { AmulError } from './amul.js'
import * as db from './db.js'
import { getProducts, resolvePincode } from './stock.js'
import { tg, send, edit, editMarkup, answer } from './tg.js'
import * as v from './views.js'

const MAX_PINCODES = 5
const MAX_FAVS = 25
const MAX_TRACKS = 25
const AMUL_DOWN = '⚠️ Amul\'s site isn\'t responding right now. Try again in a minute.'

export async function handleUpdate(env, update) {
  if (update.message) return onMessage(env, update.message)
  if (update.callback_query) return onCallback(env, update.callback_query)
}

function allowed(env, userId) {
  const list = String(env.ALLOWED_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return !list.length || list.includes(String(userId))
}

const skuSet = (rows) => new Set(rows.map((r) => r.sku))

async function marks(env, chatId) {
  const [favs, tracks] = await Promise.all([db.listFavs(env, chatId), db.listTracks(env, chatId)])
  return { favs: skuSet(favs), tracks: skuSet(tracks) }
}

// ---------- messages ----------

async function onMessage(env, msg) {
  if (msg.chat?.type !== 'private' || !msg.from) return
  const chatId = msg.chat.id
  if (!allowed(env, msg.from.id)) {
    return send(env, chatId, { text: `🔒 This bot is private.\n\nAsk the owner to add your ID: <code>${msg.from.id}</code>` })
  }
  const user = await db.touchUser(env, msg.from)
  const text = (msg.text ?? '').trim()
  if (!text) return

  const cmd = text.startsWith('/') ? text.slice(1).split(/[\s@]/)[0].toLowerCase() : null
  const arg = cmd ? text.split(/\s+/)[1] : undefined
  const menu = Object.entries(v.MENU).find(([, label]) => label === text)?.[0] ?? v.LEGACY_MENU[text]

  // Any command or menu button cancels a pending "send me your pincode".
  if ((cmd || menu) && user.awaiting) {
    await db.updateUser(env, chatId, { awaiting: null })
    user.awaiting = null
  }

  try {
    switch (cmd ?? menu) {
      case 'start':
        // Tapped product link in a list: t.me/<bot>?start=p_<sku>
        if (arg?.startsWith('p_')) return openProductLink(env, user, msg, arg.slice(2))
        await send(env, chatId, v.welcomeView(user))
        if (!user.pincode) return askPincode(env, user)
        return sendHome(env, user)
      case 'menu':
        return sendHome(env, user)
      case 'products':
      case 'list':
        return withRegion(env, user, async (products) =>
          send(env, chatId, v.productsView(env, user, products, await marks(env, chatId))))
      case 'favs':
      case 'fav':
      case 'favourites':
      case 'favorites':
        return withRegion(env, user, async (products) => {
          const [favs, tracks] = await Promise.all([db.listFavs(env, chatId), db.listTracks(env, chatId)])
          return send(env, chatId, v.favsView(env, user, favs, products, skuSet(tracks)))
        })
      case 'tracking':
      case 'track':
      case 'tracked':
        return withRegion(env, user, async (products) =>
          send(env, chatId, v.trackingView(env, user, await db.listTracks(env, chatId), products)))
      case 'setpincode':
      case 'addpincode':
        return arg ? addPincode(env, user, arg) : askPincode(env, user)
      case 'pincodes':
      case 'pincode':
        if (arg) return addPincode(env, user, arg)
        return send(env, chatId, v.pincodesView(user, await db.listPincodes(env, chatId)))
      case 'settings':
      case 'alerts':
        return send(env, chatId, v.settingsView(user, env))
      case 'status':
        return send(env, chatId, v.statusView(user, JSON.parse((await db.getMeta(env, 'last_sweep')) ?? 'null')))
      case 'help':
        return send(env, chatId, v.helpView(env))
      case 'cancel':
        return send(env, chatId, { text: '👍 Cancelled.', reply_markup: v.mainKeyboard })
    }
    if (cmd) return send(env, chatId, { text: 'I don\'t know that command. Use the buttons below 👇', reply_markup: v.mainKeyboard })

    if (user.awaiting === 'pincode' || /^\d{6}$/.test(text.replace(/\s/g, ''))) {
      return addPincode(env, user, text)
    }
    return send(env, chatId, { text: 'Use the buttons below 👇 or send a 6-digit pincode.', reply_markup: v.mainKeyboard })
  } catch (err) {
    console.error(`message ${chatId} "${text}" failed: ${err.stack ?? err}`)
    await send(env, chatId, { text: err instanceof AmulError ? AMUL_DOWN : '⚠️ Something went wrong. Try again.' })
  }
}

/** Run `fn(products)` for the user's region, or ask for a pincode first. */
async function withRegion(env, user, fn) {
  if (!user.substore) return send(env, user.chat_id, v.needPincodeView())
  return fn(await getProducts(env, user.substore))
}

async function openProductLink(env, user, msg, sku) {
  // Remove the "/start p_…" bubble the link tap produced, to keep the chat clean.
  tg(env, 'deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id }).catch(() => {})
  return withRegion(env, user, async (products) => {
    const p = products.find((x) => x.sku === sku)
    if (!p) return send(env, user.chat_id, { text: '😕 That product isn\'t sold in your region right now.' })
    const m = await marks(env, user.chat_id)
    return send(env, user.chat_id, v.productView(env, user, p, { fav: m.favs.has(sku), track: m.tracks.has(sku) }, 'l'))
  })
}

async function sendHome(env, user) {
  const m = await marks(env, user.chat_id)
  return send(env, user.chat_id, v.homeView(user, { favs: m.favs.size, tracks: m.tracks.size }))
}

async function askPincode(env, user) {
  await db.updateUser(env, user.chat_id, { awaiting: 'pincode' })
  return send(env, user.chat_id, v.askPincodeView())
}

async function addPincode(env, user, raw) {
  const chatId = user.chat_id
  const pincode = String(raw).replace(/\s/g, '')
  if (!/^[1-9]\d{5}$/.test(pincode)) {
    await db.updateUser(env, chatId, { awaiting: 'pincode' })
    return send(env, chatId, v.badPincodeView())
  }
  const pins = await db.listPincodes(env, chatId)
  if (!pins.some((p) => p.pincode === pincode) && pins.length >= MAX_PINCODES) {
    await db.updateUser(env, chatId, { awaiting: null })
    return send(env, chatId, {
      text: `You can save up to ${MAX_PINCODES} pincodes. Remove one first.`,
      reply_markup: v.pincodesView(user, pins).reply_markup
    })
  }
  const substore = await resolvePincode(env, pincode)
  if (!substore) {
    await db.updateUser(env, chatId, { awaiting: 'pincode' })
    return send(env, chatId, v.notServedView(pincode))
  }
  await db.savePincode(env, chatId, pincode, substore)
  return send(env, chatId, v.pincodeSavedView(pincode, substore))
}

// ---------- button taps ----------

async function onCallback(env, cq) {
  const chatId = cq.message?.chat?.id
  if (!chatId || !allowed(env, cq.from.id)) return answer(env, cq.id, '🔒 Private bot')
  const user = await db.touchUser(env, cq.from)
  let toast = ''
  try {
    toast = (await route(env, user, cq)) ?? ''
  } catch (err) {
    console.error(`callback ${chatId} "${cq.data}" failed: ${err.stack ?? err}`)
    toast = err instanceof AmulError ? AMUL_DOWN : '⚠️ Something went wrong. Try again.'
  }
  await answer(env, cq.id, toast).catch(() => {})
}

/** Swap/drop buttons on an alert message without refetching anything. */
function patchMarkup(markup, fn) {
  const rows = (markup?.inline_keyboard ?? []).map((row) => row.map(fn).filter(Boolean)).filter((r) => r.length)
  return { inline_keyboard: rows }
}

/** Returns the toast text to show. */
async function route(env, user, cq) {
  const chatId = user.chat_id
  const msgId = cq.message.message_id
  const show = (view) => edit(env, chatId, msgId, view)
  const [kind, a, b, c] = String(cq.data ?? '').split(':')

  const regionProducts = async (fresh = false) => {
    if (!user.substore) {
      await show(v.needPincodeView())
      return null
    }
    return getProducts(env, user.substore, { fresh })
  }
  const showCard = async (products, sku, back) => {
    const p = products.find((x) => x.sku === sku)
    if (!p) return false
    const m = await marks(env, chatId)
    await show(v.productView(env, user, p, { fav: m.favs.has(sku), track: m.tracks.has(sku) }, back))
    return true
  }
  const showFavs = async (products) => {
    const [favs, tracks] = await Promise.all([db.listFavs(env, chatId), db.listTracks(env, chatId)])
    await show(v.favsView(env, user, favs, products, skuSet(tracks)))
  }
  const showTracking = async (products) => show(v.trackingView(env, user, await db.listTracks(env, chatId), products))

  switch (kind) {
    case 'noop':
      return

    case 'H': {
      const m = await marks(env, chatId)
      return void (await show(v.homeView(user, { favs: m.favs.size, tracks: m.tracks.size })))
    }

    case 'L': {
      // L:<a|i>:<page>[:r]
      const products = await regionProducts(c === 'r')
      if (!products) return
      const opts = { filter: a === 'i' ? 'i' : 'a', page: Number(b) || 0 }
      await show(v.productsView(env, user, products, await marks(env, chatId), opts))
      return c === 'r' ? '🔄 Updated' : undefined
    }

    case 'P': {
      const products = await regionProducts()
      if (!products) return
      return (await showCard(products, a, b || 'l')) ? undefined : 'Not sold in your region right now.'
    }

    case 'F+':
    case 'F-': {
      const products = await regionProducts()
      if (!products) return
      const p = products.find((x) => x.sku === a)
      if (kind === 'F+') {
        if ((await db.listFavs(env, chatId)).length >= MAX_FAVS) return `You can have up to ${MAX_FAVS} favourites.`
        await db.addFav(env, chatId, a, p?.name ?? a)
      } else {
        await db.removeFav(env, chatId, a)
      }
      await showCard(products, a, b || 'l')
      return kind === 'F+' ? '⭐ Added to favourites' : '✖️ Removed from favourites'
    }

    case 'T+':
    case 'T-': {
      const products = await regionProducts()
      if (!products) return
      const p = products.find((x) => x.sku === a)
      if (kind === 'T+') {
        if ((await db.listTracks(env, chatId)).length >= MAX_TRACKS) return `You can track up to ${MAX_TRACKS} products.`
        await db.addTrack(env, chatId, a, p?.name ?? a, p?.inStock ?? false)
      } else {
        await db.removeTrack(env, chatId, a)
      }
      if (b === 'x') {
        // Alert message: flip the button in place.
        await editMarkup(env, chatId, msgId, patchMarkup(cq.message.reply_markup, (k) =>
          kind === 'T-' && k.callback_data?.startsWith('ACK:') ? null
            : k.callback_data === `T-:${a}:x` ? { text: '🔔 Track again', callback_data: `T+:${a}:x` }
              : k.callback_data === `T+:${a}:x` ? { text: '🔕 Stop tracking', callback_data: `T-:${a}:x` }
                : k))
      } else {
        await showCard(products, a, b || 'l')
      }
      if (kind === 'T-') return '🔕 Stopped tracking'
      return p?.inStock ? '🔔 Tracking — it\'s in stock right now!' : '🔔 Tracking. I\'ll message you when it\'s back.'
    }

    case 'FL': {
      const products = await regionProducts(a === 'r')
      if (!products) return
      await showFavs(products)
      return a === 'r' ? '🔄 Updated' : undefined
    }

    case 'FT': {
      // Toggle tracking straight from the favourites list.
      const products = await regionProducts()
      if (!products) return
      const p = products.find((x) => x.sku === a)
      const tracked = skuSet(await db.listTracks(env, chatId))
      let toast
      if (tracked.has(a)) {
        await db.removeTrack(env, chatId, a)
        toast = '🔕 Stopped tracking'
      } else {
        if (tracked.size >= MAX_TRACKS) return `You can track up to ${MAX_TRACKS} products.`
        await db.addTrack(env, chatId, a, p?.name ?? a, p?.inStock ?? false)
        toast = `🔔 Tracking ${p ? v.shortName(p.name) : a}`
      }
      await showFavs(products)
      return toast
    }

    case 'TL': {
      const products = await regionProducts(a === 'r')
      if (!products) return
      await showTracking(products)
      return a === 'r' ? '🔄 Updated' : undefined
    }

    case 'TR': {
      await db.removeTrack(env, chatId, a)
      const products = await regionProducts()
      if (products) await showTracking(products)
      return '🔕 Stopped tracking'
    }

    case 'ACK':
      await db.ackTrack(env, chatId, a)
      await editMarkup(env, chatId, msgId, patchMarkup(cq.message.reply_markup, (k) =>
        k.callback_data?.startsWith('ACK:') ? null : k))
      return '👍 No more reminders until the next restock.'

    case 'PL':
      return void (await show(v.pincodesView(user, await db.listPincodes(env, chatId))))

    case 'PA':
      await askPincode(env, user)
      return

    case 'PS': {
      const pin = (await db.listPincodes(env, chatId)).find((p) => p.pincode === a)
      if (!pin) return 'That pincode isn\'t saved anymore.'
      await db.updateUser(env, chatId, { pincode: pin.pincode, substore: pin.substore })
      Object.assign(user, pin)
      await show(v.pincodesView(user, await db.listPincodes(env, chatId)))
      return `📍 Switched to ${pin.pincode}, ${v.region(pin.substore)}`
    }

    case 'PD': {
      await db.deletePincode(env, chatId, a)
      const pins = await db.listPincodes(env, chatId)
      if (user.pincode === a) {
        const next = pins[0] ?? { pincode: null, substore: null }
        await db.updateUser(env, chatId, next)
        Object.assign(user, next)
      }
      await show(v.pincodesView(user, pins))
      return `🗑 Removed ${a}`
    }

    case 'AL':
      return void (await show(v.settingsView(user, env)))

    case 'AM': {
      if (!v.MODES[a]) return
      await db.updateUser(env, chatId, { mode: a })
      user.mode = a
      await show(v.settingsView(user, env))
      return `${v.MODES[a].icon} ${v.MODES[a].label}`
    }

    case 'AP': {
      const paused = user.paused ? 0 : 1
      await db.updateUser(env, chatId, { paused })
      user.paused = paused
      await show(v.settingsView(user, env))
      return paused ? '⏸ Alerts paused' : '▶️ Alerts on'
    }
  }

  // Unknown button (e.g. from an older version of the bot): show the menu.
  const m = await marks(env, chatId)
  await show(v.homeView(user, { favs: m.favs.size, tracks: m.tracks.size }))
  return 'That button is outdated — here\'s the menu.'
}
