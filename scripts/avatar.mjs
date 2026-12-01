/**
 * Build the bot avatar: Amul wordmark + alert bell badge.
 *   node scripts/avatar.mjs        -> assets/avatar.svg, assets/avatar.png
 * Needs `rsvg-convert` (librsvg) on PATH for the PNG.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const SIZE = 640
const C = SIZE / 2
const RED = '#ff0113' // sampled from the Amul wordmark

const logo = readFileSync(new URL('../assets/amul-logo.svg', import.meta.url))
const [, vbW, vbH] = String(logo).match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/).map(Number)
const logoW = 470
const logoH = (logoW * vbH) / vbW
const logoUri = `data:image/svg+xml;base64,${logo.toString('base64')}`

// Bell drawn around (0,0), ~110 px tall.
const bell = `
  <rect x="-8" y="-54" width="16" height="18" rx="8"/>
  <path d="M0 -42 c-28 0 -45 20 -45 47 v20 l-14 18 h118 l-14 -18 v-20 c0 -27 -17 -47 -45 -47z"/>
  <circle cy="52" r="12"/>`

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <rect width="${SIZE}" height="${SIZE}" fill="#ffffff"/>
  <circle cx="${C}" cy="${C}" r="${C - 14}" fill="none" stroke="${RED}" stroke-width="20"/>
  <image href="${logoUri}" x="${C - logoW / 2}" y="${C - logoH / 2 + 10}" width="${logoW}" height="${logoH}"/>
  <text x="${C}" y="${C + logoH / 2 + 62}" text-anchor="middle" font-family="Noto Sans" font-weight="800"
        font-size="32" letter-spacing="8" fill="#2b2b2b">PROTEIN ALERTS</text>
  <g transform="translate(462 168)">
    <circle r="82" fill="#ffc93c" stroke="#ffffff" stroke-width="14"/>
    <g fill="${RED}" transform="scale(0.85)">${bell}</g>
  </g>
</svg>
`

const out = new URL('../assets/', import.meta.url)
writeFileSync(new URL('avatar.svg', out), svg)
execFileSync('rsvg-convert', ['-w', String(SIZE), '-h', String(SIZE), '-o', new URL('avatar.png', out).pathname, new URL('avatar.svg', out).pathname])
console.log('wrote assets/avatar.svg and assets/avatar.png')
