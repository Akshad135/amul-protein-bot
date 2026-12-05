/** D1 queries. Every bound value must be non-undefined (D1 rejects undefined). */

const now = () => Date.now()

// ---------- users ----------

/** Create or refresh a user from a Telegram `from` object. Clears `blocked`. */
export async function touchUser(env, from) {
  return env.DB.prepare(
    `INSERT INTO users (chat_id, first_name, username, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?4)
     ON CONFLICT (chat_id) DO UPDATE SET
       first_name = excluded.first_name,
       username   = excluded.username,
       blocked    = 0,
       updated_at = excluded.updated_at
     RETURNING *`
  )
    .bind(from.id, from.first_name ?? null, from.username ?? null, now())
    .first()
}

const USER_FIELDS = new Set(['pincode', 'substore', 'mode', 'paused', 'blocked', 'awaiting'])

export async function updateUser(env, chatId, fields) {
  const keys = Object.keys(fields).filter((k) => USER_FIELDS.has(k))
  if (!keys.length) return
  const sets = keys.map((k, i) => `${k} = ?${i + 1}`).join(', ')
  await env.DB.prepare(`UPDATE users SET ${sets}, updated_at = ?${keys.length + 1} WHERE chat_id = ?${keys.length + 2}`)
    .bind(...keys.map((k) => fields[k] ?? null), now(), chatId)
    .run()
}

// ---------- pincodes ----------

export async function listPincodes(env, chatId) {
  const { results } = await env.DB.prepare(
    'SELECT pincode, substore FROM pincodes WHERE chat_id = ? ORDER BY created_at'
  ).bind(chatId).all()
  return results
}

export async function savePincode(env, chatId, pincode, substore) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO pincodes (chat_id, pincode, substore, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (chat_id, pincode) DO UPDATE SET substore = excluded.substore`
    ).bind(chatId, pincode, substore, now()),
    env.DB.prepare('UPDATE users SET pincode = ?, substore = ?, awaiting = NULL, updated_at = ? WHERE chat_id = ?')
      .bind(pincode, substore, now(), chatId)
  ])
}

export async function deletePincode(env, chatId, pincode) {
  await env.DB.prepare('DELETE FROM pincodes WHERE chat_id = ? AND pincode = ?').bind(chatId, pincode).run()
}

/** Cached pincode -> substore. Returns undefined when unknown or stale. */
export async function cachedSubstore(env, pincode) {
  const row = await env.DB.prepare('SELECT substore, checked_at FROM pincode_map WHERE pincode = ?')
    .bind(pincode).first()
  if (!row) return undefined
  // Served pincodes rarely change; re-check unserved ones daily.
  const ttl = row.substore ? 30 * 86400_000 : 86400_000
  return now() - row.checked_at < ttl ? row.substore : undefined
}

export async function cacheSubstore(env, pincode, substore) {
  await env.DB.prepare(
    `INSERT INTO pincode_map (pincode, substore, checked_at) VALUES (?, ?, ?)
     ON CONFLICT (pincode) DO UPDATE SET substore = excluded.substore, checked_at = excluded.checked_at`
  ).bind(pincode, substore ?? null, now()).run()
}

// ---------- favourites (bookmarks, no alerts) ----------

export async function listFavs(env, chatId) {
  const { results } = await env.DB.prepare(
    'SELECT sku, name FROM favs WHERE chat_id = ? ORDER BY created_at'
  ).bind(chatId).all()
  return results
}

export async function addFav(env, chatId, sku, name) {
  await env.DB.prepare(
    `INSERT INTO favs (chat_id, sku, name, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (chat_id, sku) DO NOTHING`
  ).bind(chatId, sku, name, now()).run()
}

export async function removeFav(env, chatId, sku) {
  await env.DB.prepare('DELETE FROM favs WHERE chat_id = ? AND sku = ?').bind(chatId, sku).run()
}

// ---------- tracking (sends alerts) ----------

export async function listTracks(env, chatId) {
  const { results } = await env.DB.prepare(
    'SELECT sku, name FROM tracks WHERE chat_id = ? ORDER BY created_at'
  ).bind(chatId).all()
  return results
}

/** `acked` = 1 when the item is already in stock, so "keep reminding" does not fire for it. */
export async function addTrack(env, chatId, sku, name, inStock) {
  await env.DB.prepare(
    `INSERT INTO tracks (chat_id, sku, name, acked, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (chat_id, sku) DO NOTHING`
  ).bind(chatId, sku, name, inStock ? 1 : 0, now()).run()
}

export async function removeTrack(env, chatId, sku) {
  await env.DB.prepare('DELETE FROM tracks WHERE chat_id = ? AND sku = ?').bind(chatId, sku).run()
}

export async function ackTrack(env, chatId, sku) {
  await env.DB.prepare('UPDATE tracks SET acked = 1 WHERE chat_id = ? AND sku = ?').bind(chatId, sku).run()
}

export async function markAlerted(env, chatId, sku) {
  await env.DB.prepare('UPDATE tracks SET last_alert_at = ?, acked = 0 WHERE chat_id = ? AND sku = ?')
    .bind(now(), chatId, sku).run()
}

/** Everyone tracking something in this region, with their alert settings. */
export async function watchers(env, substore) {
  const { results } = await env.DB.prepare(
    `SELECT t.chat_id, t.sku, t.acked, t.last_alert_at, u.mode, u.pincode, u.substore
       FROM tracks t JOIN users u ON u.chat_id = t.chat_id
      WHERE u.substore = ? AND u.paused = 0 AND u.blocked = 0`
  ).bind(substore).all()
  return results
}

/** Regions that have at least one active user tracking something. */
export async function watchedSubstores(env) {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT u.substore FROM users u
      WHERE u.substore IS NOT NULL AND u.paused = 0 AND u.blocked = 0
        AND EXISTS (SELECT 1 FROM tracks t WHERE t.chat_id = u.chat_id)`
  ).all()
  return results.map((r) => r.substore)
}

/** Any region a user has picked (health probe when nobody is tracking). */
export async function anySubstore(env) {
  const row = await env.DB.prepare('SELECT substore FROM users WHERE substore IS NOT NULL LIMIT 1').first()
  return row?.substore ?? null
}

// ---------- meta ----------

export async function getMeta(env, key) {
  return env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first('value')
}

export async function setMeta(env, key, value) {
  await env.DB.prepare(
    `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, String(value), now()).run()
}
