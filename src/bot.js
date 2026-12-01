/** Telegram update routing: messages (commands, menu buttons, pincode replies) and button taps. */
import { AmulError } from './amul.js'
import * as db from './db.js'
import { getProducts, resolvePincode } from './stock.js'
import { send, edit, editMarkup, answer } from './tg.js'
import * as v from './views.js'

const MAX_PINCODES = 5
const MAX_FAVS = 25
const AMUL_DOWN = '⚠️ Amul\'s site isn\'t responding right now. Try again in a minute.'

export async function handleUpdate(env, update) {
  if (update.message) return onMessage(env, update.message)
  if (update.callback_query) return onCallback(env, update.callback_query)
}

function allowed(env, userId) {
  const list = String(env.ALLOWED_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return !list.length || list.includes(String(userId))
}

const favSkus = async (env, chatId) => new Set((await db.listFavs(env, chatId)).map((f) => f.sku))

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
  const menu = Object.entries(v.MENU).find(([, label]) => label === text)?.[0]

  // Any command or menu button cancels a pending "send me your pincode".
  if ((cmd || menu) && user.awaiting) {
    await db.updateUser(env, chatId, { awaiting: null })
    user.awaiting = null
  }

  try {
    switch (cmd ?? menu) {
      case 'start':
        await send(env, chatId, v.welcomeView(user))
        if (!user.pincode) return askPincode(env, user)
        return sendHome(env, user)
      case 'menu':
        return sendHome(env, user)
      case 'products':
      case 'list':
        return sendProducts(env, user)
      case 'favs':
      case 'fav':
      case 'favourites':
      case 'favorites':
        return sendFavs(env, user)
      case 'setpincode':
      case 'addpincode':
        return arg ? addPincode(env, user, arg) : askPincode(env, user)
      case 'pincodes':
      case 'pincode':
        if (arg) return addPincode(env, user, arg)
        return send(env, chatId, v.pincodesView(user, await db.listPincodes(env, chatId)))
      case 'alerts':
      case 'settings':
        return send(env, chatId, v.alertsView(user, env))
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

async function sendHome(env, user) {
  return send(env, user.chat_id, v.homeView(user, await db.countFavs(env, user.chat_id)))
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

async function sendProducts(env, user) {
  if (!user.substore) return send(env, user.chat_id, v.needPincodeView())
  const products = await getProducts(env, user.substore)
  return send(env, user.chat_id, v.productsView(user, products, await favSkus(env, user.chat_id)))
}

async function sendFavs(env, user) {
  if (!user.substore) return send(env, user.chat_id, v.needPincodeView())
  const [favs, products] = await Promise.all([db.listFavs(env, user.chat_id), getProducts(env, user.substore)])
  return send(env, user.chat_id, v.favsView(user, favs, products))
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
function patchAlertMarkup(markup, fn) {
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

  switch (kind) {
    case 'noop':
      return
    case 'H':
      return void (await show(v.homeView(user, await db.countFavs(env, chatId))))

    case 'L': {
      const products = await regionProducts(c === 'r')
      if (!products) return
      await show(v.productsView(user, products, await favSkus(env, chatId), { page: Number(a) || 0, filter: b === 'i' ? 'i' : 'a' }))
      return c === 'r' ? '🔄 Updated' : undefined
    }

    case 'P': {
      const products = await regionProducts()
      if (!products) return
      const p = products.find((x) => x.sku === a)
      if (!p) return 'Not sold in your region right now.'
      return void (await show(v.productView(user, p, (await favSkus(env, chatId)).has(a), b || 'l0a')))
    }

    case 'F+': {
      if (await db.countFavs(env, chatId) >= MAX_FAVS) return `You can have up to ${MAX_FAVS} favourites.`
      const products = await regionProducts()
      if (!products) return
      const p = products.find((x) => x.sku === a)
      await db.addFav(env, chatId, a, p?.name ?? a, p?.inStock ?? false)
      if (b === 'x') {
        await editMarkup(env, chatId, msgId, patchAlertMarkup(cq.message.reply_markup, (k) =>
          k.callback_data === `F+:${a}:x` ? { text: '💔 Stop watching', callback_data: `F-:${a}:x` } : k))
      } else if (p) {
        await show(v.productView(user, p, true, b || 'l0a'))
      }
      return p?.inStock ? '⭐ Added — it\'s in stock right now!' : '⭐ Added. I\'ll ping you when it\'s back.'
    }

    case 'F-': {
      await db.removeFav(env, chatId, a)
      if (b === 'x') {
        await editMarkup(env, chatId, msgId, patchAlertMarkup(cq.message.reply_markup, (k) =>
          k.callback_data?.startsWith('ACK:') ? null
            : k.callback_data === `F-:${a}:x` ? { text: '⭐ Watch again', callback_data: `F+:${a}:x` } : k))
      } else if (b === 'f') {
        const products = await regionProducts()
        if (products) await show(v.favsView(user, await db.listFavs(env, chatId), products))
      } else {
        const products = await regionProducts()
        const p = products?.find((x) => x.sku === a)
        if (p) await show(v.productView(user, p, false, b || 'l0a'))
      }
      return '💔 Removed from favourites'
    }

    case 'FL': {
      const products = await regionProducts(a === 'r')
      if (!products) return
      await show(v.favsView(user, await db.listFavs(env, chatId), products))
      return a === 'r' ? '🔄 Updated' : undefined
    }

    case 'ACK':
      await db.ackFav(env, chatId, a)
      await editMarkup(env, chatId, msgId, patchAlertMarkup(cq.message.reply_markup, (k) =>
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
      return `📍 Switched to ${pin.pincode} · ${v.region(pin.substore)}`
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
      return void (await show(v.alertsView(user, env)))

    case 'AM': {
      if (!v.MODES[a]) return
      await db.updateUser(env, chatId, { mode: a })
      user.mode = a
      await show(v.alertsView(user, env))
      return `${v.MODES[a].icon} ${v.MODES[a].label}`
    }

    case 'AP': {
      const paused = user.paused ? 0 : 1
      await db.updateUser(env, chatId, { paused })
      user.paused = paused
      await show(v.alertsView(user, env))
      return paused ? '⏸ Alerts paused' : '▶️ Alerts on'
    }
  }
}
