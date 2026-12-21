// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

/**
 * Shared wire helpers for the WorkBuddy cloud gateway: errors, cookies, paths.
 * @module lib/net.js
 */

export const DEFAULT_BASE_URL = 'https://www.workbuddy.cn'

/** Desktop Chrome UA. The gateway binds the issued `session` cookie to the UA that logged in. */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** A failure with a stable reason so tools can report it without re-guessing. */
export class WorkBuddyError extends Error {
  /**
   * @param message - human/model facing detail.
   * @param options - `status` (HTTP code, -1 when none), `reason` (`unauthorized` | `not_found` | `network` | `cloud`).
   */
  constructor(message, { status = -1, reason = 'cloud' } = {}) {
    super(message)
    this.name = 'WorkBuddyError'
    this.status = status
    this.reason = reason
  }
}

/** @returns trimmed non-empty string, else the fallback (`null` for absent `null`/`undefined`/"null"). */
export function str(value, fallback = '') {
  if (value === null || value === undefined) return fallback
  const text = String(value).trim()
  if (text.length === 0 || text === 'null') return fallback
  return text
}

/** @returns the number held by a JSON value, or the fallback when it is not numeric. */
export function num(value, fallback = undefined) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return fallback
}

/** @returns the base URL with any trailing slashes removed. */
export function normalizeBase(url) {
  const text = str(url, DEFAULT_BASE_URL).replace(/\/+$/, '')
  return /^https?:\/\//.test(text) ? text : `https://${text.replace(/^\/\//, '')}`
}

/** @returns the URL upgraded to https with trailing slashes removed. */
export function normalizeUrl(url) {
  return str(url).replace(/^http:\/\//, 'https://').replace(/\/+$/, '')
}

/**
 * Parse a pasted cookie into a name→value map.
 * Accepts `a=1; b=2`, one cookie per line, a JSON object (`{name: "value"}` or `{name: {value}}`),
 * and a `curl`-style `-H "Cookie: ..."` line.
 * @returns the map; empty when nothing parsed.
 */
export function parseCookies(raw) {
  const out = {}
  const text = String(raw ?? '').trim()
  if (!text) return out
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      for (const [key, value] of Object.entries(parsed)) {
        const item = value && typeof value === 'object' ? value.value : value
        if (typeof item === 'string' || typeof item === 'number') out[key] = String(item).trim()
      }
      return out
    } catch {
      // fall through to header parsing
    }
  }
  const lines = text.split(/\r?\n/).flatMap(line => {
    const match = /cookie:\s*(.+)$/i.exec(line.trim())
    return [(match ? match[1] : line).trim()]
  })
  for (const line of lines) {
    for (const part of line.split(/;\s*,\s*;|;\s*/)) {
      const pair = part.trim().replace(/^Cookie:\s*/i, '')
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (name) out[name] = value
    }
  }
  return out
}

/** @returns a `Cookie:` header value, or '' when the jar is empty. */
export function cookieHeader(cookies) {
  return Object.entries(cookies)
    .filter(([, value]) => value !== '' && value !== undefined && value !== null)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ')
}

/** Fold `Set-Cookie` values from one response into the jar. */
export function captureCookies(res, cookies) {
  const list = typeof res.headers?.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers?.get?.('set-cookie')].filter(Boolean)
  for (const line of list) {
    const pair = String(line).split(';')[0]
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (value === '' || /^deleted$/i.test(value) || /;\s*expires=thu, 0?1 jan 1970/i.test(String(line))) delete cookies[name]
    else cookies[name] = value
  }
}

/** @returns the response body as text, or '' when the stream already went. */
export async function safeText(res) {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

/** @returns a redirect status. */
export function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/**
 * Join a sandbox path safely. Rejects traversal and absolute escapes.
 * @returns the normalized absolute sandbox path.
 */
export function sandboxPath(...segments) {
  const parts = []
  for (const segment of segments) {
    const text = String(segment ?? '')
    if (!text) continue
    if (text.includes('\0') || text.includes('\\')) throw new WorkBuddyError(`非法路径：${text}`)
    for (const piece of text.split('/')) {
      if (piece === '' || piece === '.') continue
      if (piece === '..') throw new WorkBuddyError(`非法路径（不允许 ..）：${text}`)
      parts.push(piece)
    }
  }
  return '/' + parts.join('/')
}

/**
 * Confirm one sandbox path stays inside the allowed roots.
 * @throws {WorkBuddyError} when it escapes.
 */
export function assertAllowed(path, roots) {
  const allowed = roots.length === 0 ? ['/workspace'] : roots
  const hit = allowed.find(root => path === root || path.startsWith(root.endsWith('/') ? root : root + '/'))
  if (hit === undefined) {
    throw new WorkBuddyError(`路径 ${path} 不在允许的沙箱目录内（${allowed.join(', ')}）`, { reason: 'not_found' })
  }
  return path
}

/** Official rule: `/root` and its children read as `root`, everything else (incl. `/workspace`) as `user`. */
export function usernameFor(path) {
  return path === '/root' || path.startsWith('/root/') ? 'root' : 'user'
}

/** @returns the byte count as a compact human string. */
export function bytes(n) {
  const value = num(n, 0) ?? 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

/** Truncate model-facing text, keeping the head and noting the cut. */
export function clip(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n… [truncated ${value.length - max} chars]`
}
