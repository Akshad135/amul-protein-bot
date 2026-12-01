/** Thin Telegram Bot API wrapper. */

export class TgError extends Error {
  constructor(method, code, description) {
    super(`Telegram ${method} -> ${code}: ${description}`)
    this.name = 'TgError'
    this.code = code
    this.description = description ?? ''
  }
}

export async function tg(env, method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  })
  const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))
  if (!json.ok) throw new TgError(method, json.error_code ?? res.status, json.description)
  return json.result
}

/** The user blocked the bot / deleted their account. */
export const isUnreachable = (err) =>
  err instanceof TgError &&
  (err.code === 403 || /chat not found|user is deactivated|bot was blocked/i.test(err.description))

const isNotModified = (err) => err instanceof TgError && /message is not modified/i.test(err.description)

/** view = { text, reply_markup?, link_preview_options? } */
export const send = (env, chatId, view) =>
  tg(env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', ...view })

export async function edit(env, chatId, messageId, view) {
  try {
    return await tg(env, 'editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'HTML',
      ...view
    })
  } catch (err) {
    if (!isNotModified(err)) throw err
  }
}

export async function editMarkup(env, chatId, messageId, reply_markup) {
  try {
    return await tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup })
  } catch (err) {
    if (!isNotModified(err)) throw err
  }
}

export const answer = (env, callbackId, text = '', showAlert = false) =>
  tg(env, 'answerCallbackQuery', { callback_query_id: callbackId, text, show_alert: showAlert })
