/**
 * Test harness: real worker code + node:sqlite standing in for D1 +
 * a fake Telegram API that records calls. Amul calls go to the live site.
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'

export function makeD1({ upTo = Infinity } = {}) {
  const db = new DatabaseSync(':memory:')
  const dir = new URL('../migrations/', import.meta.url)
  for (const f of readdirSync(dir).sort().slice(0, upTo)) db.exec(readFileSync(new URL(f, dir), 'utf8'))
  const migrate = (f) => db.exec(readFileSync(new URL(f, dir), 'utf8'))

  class Stmt {
    constructor(sql, params = []) { this.sql = sql; this.params = params }
    bind(...params) {
      if (params.some((p) => p === undefined)) throw new Error(`undefined bind in: ${this.sql}`)
      return new Stmt(this.sql, params)
    }
    async all() { return { results: db.prepare(this.sql).all(...this.params) } }
    async first(col) {
      const row = db.prepare(this.sql).get(...this.params)
      return row == null ? null : col ? row[col] : { ...row }
    }
    async run() {
      const r = db.prepare(this.sql).run(...this.params)
      return { success: true, meta: { changes: Number(r.changes) } }
    }
  }
  return {
    raw: db,
    migrate,
    prepare: (sql) => new Stmt(sql),
    async batch(stmts) {
      db.exec('BEGIN')
      try {
        const out = []
        for (const s of stmts) out.push(await s.run())
        db.exec('COMMIT')
        return out
      } catch (e) { db.exec('ROLLBACK'); throw e }
    }
  }
}

/** Intercept api.telegram.org; let everything else through. */
export function fakeTelegram() {
  const calls = []
  const realFetch = globalThis.fetch
  let nextId = 100
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (!u.startsWith('https://api.telegram.org/')) return realFetch(url, init)
    const method = u.split('/').pop()
    const payload = JSON.parse(init.body)
    calls.push({ method, payload })
    return Response.json({ ok: true, result: method.startsWith('send') ? { message_id: ++nextId } : true })
  }
  return { calls, restore: () => { globalThis.fetch = realFetch }, clear: () => calls.splice(0) }
}

let updateId = 1
const FROM = { id: 4242, first_name: 'Akshad', username: 'tester' }
export const msg = (text, from = FROM) => ({
  update_id: updateId++,
  message: { message_id: updateId, from, chat: { id: from.id, type: 'private' }, date: 0, text }
})
export const tap = (data, markup, from = FROM) => ({
  update_id: updateId++,
  callback_query: {
    id: String(updateId), from, data,
    message: { message_id: 555, chat: { id: from.id, type: 'private' }, reply_markup: markup }
  }
})

/** Render a recorded call like Telegram would (roughly) for eyeballing. */
export function render({ method, payload }) {
  const text = (payload.text ?? '')
    .replace(/<a href="[^"]*">([^<]*)<\/a>/g, '[$1]↗').replace(/<\/?(b|i|s|code)>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const kb = payload.reply_markup?.inline_keyboard?.map((r) => r.map((k) => `[${k.text}]`).join(' ')).join('\n') ?? ''
  const rk = payload.reply_markup?.keyboard ? '(bottom keyboard: ' + payload.reply_markup.keyboard.flat().map((k) => k.text).join(' | ') + ')' : ''
  const fr = payload.reply_markup?.force_reply ? '(reply box opens: "' + payload.reply_markup.input_field_placeholder + '")' : ''
  const pv = payload.link_preview_options?.url ? `(image preview: ${payload.link_preview_options.url.slice(0, 60)}…)` : ''
  return [`── ${method}`, pv, text, kb, rk, fr].filter(Boolean).join('\n')
}
