/**
 * shop.amul.com client.
 *
 * Amul has no public API. The site is a StoreHippo storefront behind
 * Cloudflare; this mirrors what the site's own JS does:
 *   1. GET /user/info.js                       -> Cloudflare cookies + session `tid`
 *   2. PUT /entity/ms.settings/_/setPreferences -> bind session to a substore (region)
 *   3. GET /api/1/entity/ms.products            -> products as that region sees them
 * Every data call needs a signed `tid` header, or Amul answers 401.
 */

const SHOP = 'https://shop.amul.com'
const STORE_ID = '62fa94df8c13af2e242eba16'
const STORE_VERSION = 6

const FIELDS = [
  'name', 'alias', 'sku', 'price', 'compare_price', 'available',
  'inventory_quantity', 'inventory_low_stock_quantity',
  'inventory_allow_out_of_stock', 'max_limit_to_buy_this_product',
  'images', 'metafields'
]

const HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-IN,en;q=0.9',
  frontend: '1',
  base_url: `${SHOP}/en/browse/protein`,
  referer: `${SHOP}/en/browse/protein`,
  origin: SHOP,
  // The bootstrap endpoints only answer browsers properly.
  'user-agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
}

// Fields without which stock detection is wrong.
const REQUIRED = ['sku', 'name', 'price', 'available', 'inventory_quantity']

/** First ~160 chars of a response body, tags stripped, for error messages. */
const snippet = (text) =>
  String(text ?? '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 160)

export class AmulError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'AmulError'
    this.code = code
  }
}

export class Session {
  constructor({ cookies = {}, tid = null, substore = null, at = 0 } = {}) {
    this.cookies = { ...cookies }
    this.tid = tid
    this.substore = substore
    this.at = at
  }

  toJSON() {
    return { cookies: this.cookies, tid: this.tid, substore: this.substore, at: this.at }
  }

  /** Open a new session, optionally bound to a substore. */
  static async open(substore = null) {
    const s = new Session()
    const res = await s.#fetch(`/user/info.js?_v=${Date.now()}`, { signed: false })
    const text = await res.text()
    let info
    try {
      info = JSON.parse(text.replace(/^\s*session\s*=\s*/, '').replace(/;\s*$/, ''))
    } catch {
      throw new AmulError('unexpected /user/info.js response', 'BAD_SESSION')
    }
    if (!info?.tid) throw new AmulError('no tid in session info', 'BAD_SESSION')
    s.tid = info.tid
    s.at = Date.now()
    if (substore) await s.setSubstore(substore)
    return s
  }

  async setSubstore(substore) {
    await this.#fetch('/entity/ms.settings/_/setPreferences', {
      method: 'PUT',
      body: { data: { store: substore } }
    })
    this.substore = substore
  }

  /** 6-digit pincode -> substore id (e.g. "gujarat"), or null if not served. */
  async lookupPincode(pincode) {
    const res = await this.#fetch(
      `/entity/pincode?limit=50&filters[0][field]=pincode&filters[0][value]=${encodeURIComponent(pincode)}` +
        '&filters[0][operator]=regex&cf_cache=1h'
    )
    const json = await res.json()
    const records = json.records ?? json.data ?? []
    const hit = records.find((r) => String(r.pincode) === String(pincode))
    return hit?.substore ?? null
  }

  /** Products in a category (or matching SKUs), normalised. */
  async products({ category = 'protein', skus = null } = {}) {
    const q = FIELDS.map((f) => `fields[${f}]=1`)
    const [field, values] = skus?.length ? ['sku', skus] : ['categories', [category]]
    q.push(`filters[0][field]=${field}`)
    values.forEach((v, i) => q.push(`filters[0][value][${i}]=${encodeURIComponent(v)}`))
    q.push('filters[0][operator]=in', 'filters[0][original]=1')
    q.push('limit=250', 'total=1', 'start=0', `v=${STORE_VERSION}`, 'device_type=other')

    // Brackets must stay raw: StoreHippo answers differently when they are encoded.
    const res = await this.#fetch(`/api/1/entity/ms.products?${q.join('&')}`)
    const json = await res.json()
    if (!Array.isArray(json.data)) {
      throw new AmulError(`product response had no data array: ${snippet(JSON.stringify(json))}`, 'BAD_SHAPE')
    }
    // If Amul renames or drops a field we rely on, every product would look
    // sold out. Fail loudly instead.
    const missing = REQUIRED.filter((f) => json.data.length && json.data.every((p) => p[f] === undefined))
    if (missing.length) {
      throw new AmulError(`products missing field(s): ${missing.join(', ')}`, 'BAD_SHAPE')
    }
    return json.data.map(normalize)
  }

  async #fetch(path, { method = 'GET', body, signed = true } = {}) {
    const headers = { ...HEADERS }
    const cookie = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ')
    if (cookie) headers.cookie = cookie
    if (signed) headers.tid = await this.#sign()
    if (body !== undefined) headers['content-type'] = 'application/json'

    const res = await fetch(SHOP + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const m = raw.match(/^([^=;]+)=([^;]*)/)
      if (m) this.cookies[m[1].trim()] = m[2]
    }
    if (!res.ok) {
      const body = snippet(await res.text().catch(() => ''))
      throw new AmulError(`${method} ${path.split('?')[0]} -> HTTP ${res.status}${body ? `: ${body}` : ''}`, res.status)
    }
    return res
  }

  /** tid = "<ts>:<rand>:" + sha256("<store>:<ts>:<rand>:<session tid>") */
  async #sign() {
    if (!this.tid) throw new AmulError('session not opened', 'NO_SESSION')
    const ts = Date.now()
    const rand = Math.floor(Math.random() * 1000)
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${STORE_ID}:${ts}:${rand}:${this.tid}`)
    )
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
    return `${ts}:${rand}:${hex}`
  }
}

// ---------- product helpers ----------

/**
 * Buyable for this region. `available` is the flag the site uses to show
 * "Add to cart" vs "Sold out"; quantity above the low-stock reserve is
 * also required, mirroring the storefront's own maths.
 */
export function isInStock(p) {
  if (!(Number(p.available) > 0)) return false
  const allowBackorder = [true, 1, '1'].includes(p.inventory_allow_out_of_stock)
  return allowBackorder || unitsLeft(p) > 0
}

export function unitsLeft(p) {
  const qty = Number(p.inventory_quantity) || 0
  const low = Number(p.inventory_low_stock_quantity) || 0
  return Math.max(0, qty - low)
}

export function productUrl(alias) {
  return `${SHOP}/en/product/${encodeURIComponent(alias ?? '')}`
}

function imageUrl(path) {
  if (!path) return null
  if (/^https?:\/\//.test(path)) return path
  if (path.startsWith('s/')) return `${SHOP}/${path}`
  return `${SHOP}/s/${STORE_ID}/${path}`
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…' }

function decodeEntities(s) {
  return s.replace(/&(#\d+|[a-z]+);/gi, (m, e) =>
    e[0] === '#' ? String.fromCodePoint(Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? m
  )
}

/** "<ul><li>10g Protein per pack</li>…" -> ["10g Protein per pack", …] */
function listItems(html) {
  return [...String(html ?? '').matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
    .map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 5)
}

export function normalize(p) {
  return {
    sku: String(p.sku),
    name: String(p.name ?? p.sku),
    alias: p.alias ?? '',
    price: Number(p.price) || 0,
    mrp: Number(p.compare_price) || 0,
    inStock: isInStock(p),
    units: unitsLeft(p),
    maxBuy: Number(p.max_limit_to_buy_this_product) || 0,
    image: imageUrl(p.images?.[0]?.image),
    benefits: listItems(p.metafields?.benefits)
  }
}
