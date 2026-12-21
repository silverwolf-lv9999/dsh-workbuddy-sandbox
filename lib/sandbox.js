// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

/**
 * E2B envd gateway: Connect-RPC filesystem + `/files` + streamed `process.Process/Start`.
 *
 * Two encodings, and picking the wrong one is an HTTP 415:
 * - unary (`filesystem.*`) → bare JSON, `application/json`;
 * - streaming (`process.Process/Start`) → Connect frames, `application/connect+json`,
 *   frame = flags(1 byte) + big-endian length(4 bytes) + payload.
 * @module lib/sandbox.js
 */

import { WorkBuddyError, assertAllowed, bytes as humanBytes, clip, num, sandboxPath, str, usernameFor } from './net.js'

const HEADER_SIZE = 5
const UNARY_JSON = 'application/json'
const STREAM_JSON = 'application/connect+json'
const MAX_FRAME_BYTES = 8 * 1024 * 1024
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

/** Encode one Connect frame (flags 0, big-endian length). */
export function encodeFrame(payload) {
  const body = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload
  const out = new Uint8Array(HEADER_SIZE + body.length)
  out[0] = 0
  const view = new DataView(out.buffer)
  view.setUint32(1, body.length, false)
  out.set(body, HEADER_SIZE)
  return out
}

/** @returns the payload length from a 5-byte header, or -1. */
export function frameLength(header) {
  if (header.length < HEADER_SIZE) return -1
  return new DataView(header.buffer, header.byteOffset, HEADER_SIZE).getUint32(1, false)
}

/**
 * Split a complete (already buffered) response body into frame payloads.
 * A trailing partial frame is dropped: the gateway truncating a stream is normal,
 * and every frame that did arrive stays usable.
 */
export function decodeFrames(raw) {
  const out = []
  let offset = 0
  while (offset + HEADER_SIZE <= raw.length) {
    const length = frameLength(raw.subarray(offset, offset + HEADER_SIZE))
    const start = offset + HEADER_SIZE
    if (length < 0 || length > raw.length - start) break
    out.push(raw.subarray(start, start + length))
    offset = start + length
  }
  return out
}

/** Decode base64, falling back to the raw text for gateways that send plain UTF-8. */
export function decodeB64(raw) {
  const text = str(raw)
  if (!text) return ''
  try {
    const binary = Buffer.from(text, 'base64')
    const decoded = binary.toString('utf8')
    // A plain-text payload that merely looks base64-safe is rare; trust round-trip length.
    if (Buffer.from(decoded, 'utf8').length === binary.length) return decoded
    return decoded
  } catch {
    return text
  }
}

/**
 * Merge `process.Process/Start` frames into one result.
 * `end.error` of the shape `exit status N` is an exit code, not a protocol failure.
 */
export function mergeProcessFrames(frames) {
  let stdout = ''
  let stderr = ''
  let exitCode
  let error = null
  for (const payload of frames) {
    let obj
    try {
      obj = JSON.parse(new TextDecoder().decode(payload))
    } catch {
      continue
    }
    if (obj?.error) {
      error = str(obj.error.message) || JSON.stringify(obj.error)
      continue
    }
    const event = obj?.event
    if (!event) continue
    if (event.data) {
      stdout += decodeB64(event.data.stdout)
      stderr += decodeB64(event.data.stderr)
    }
    if (event.end) {
      let code = num(event.end.exitCode, num(event.end.exit_code))
      const message = str(event.end.error)
      if (code === undefined && message) {
        const match = /(?:exit )?status (\d+)/.exec(message)
        if (match) code = Number(match[1])
      }
      // Connect/protojson omits default values, so an `end` frame without exitCode means 0.
      // A signal death keeps it unknown instead of pretending success.
      exitCode = code ?? (message.startsWith('signal: ') ? undefined : 0)
      if (message && !/^(?:exit )?status \d+$/.test(message) && !message.startsWith('signal: ')) error = message
    }
    if (exitCode === undefined) exitCode = num(event.exitCode, num(event.exit_code))
  }
  return { stdout, stderr, exitCode, error }
}

/** One sandbox access point (workspace root + token) exposed as file and process operations. */
export class SandboxGateway {
  /**
   * @param pair - `{ endpoint, token }` from the console access point.
   * @param common - `{ cookie, userAgent, origin, roots, logger }`.
   */
  constructor(pair, common = {}) {
    this.endpoint = str(pair.endpoint).replace(/\/+$/, '')
    this.token = str(pair.token)
    this.cookie = str(common.cookie)
    this.userAgent = str(common.userAgent)
    this.origin = str(common.origin)
    this.roots = common.roots ?? ['/workspace']
    this.logger = common.logger
    this.cwd = str(pair.cwd, '/workspace')
    if (!this.endpoint || !this.token) throw new WorkBuddyError('沙箱接入点缺少 endpoint 或 token')
  }

  headers(extra = {}) {
    const out = {
      'User-Agent': this.userAgent,
      'X-Access-Token': this.token,
      ...extra,
    }
    if (this.cookie) out.Cookie = this.cookie
    if (this.origin) out.Origin = this.origin
    return out
  }

  /** Unary Connect call: bare JSON in, bare JSON out. */
  async unary(method, body, { timeoutMs = 30000 } = {}) {
    const url = `${this.endpoint}/filesystem.Filesystem/${method}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: this.headers({
          'Content-Type': UNARY_JSON,
          Accept: UNARY_JSON,
          'Connect-Protocol-Version': '1',
        }),
        body: JSON.stringify(body),
      })
      const text = await res.text()
      if (!res.ok) {
        throw new WorkBuddyError(`${method} 失败：HTTP ${res.status} ${text.slice(0, 200)}`, {
          status: res.status,
          reason: res.status === 401 || res.status === 403 || res.status === 404 ? 'unauthorized' : 'cloud',
        })
      }
      try {
        return text ? JSON.parse(text) : {}
      } catch {
        // Older gateways answer with a bare array for list-style calls.
        return { entries: JSON.parse(text) }
      }
    } catch (error) {
      if (error instanceof WorkBuddyError) throw error
      throw new WorkBuddyError(`${method} 请求失败：${error?.message ?? error}`, { reason: 'network' })
    } finally {
      clearTimeout(timer)
    }
  }

  /** List one directory (depth 1). Entries are sorted directories-first. */
  async listDir(path, { depth = 1 } = {}) {
    const dir = assertAllowed(path, this.roots)
    const data = await this.unary('ListDir', { path: dir, depth })
    const raw = Array.isArray(data) ? data
      : data?.entries ?? data?.result?.entries ?? data?.data?.entries ?? data?.files ?? data?.items ?? []
    return raw.map(entry => toEntry(entry, dir)).filter(entry => entry !== null).sort(compareEntries)
  }

  async makeDir(path) {
    await this.unary('MakeDir', { path: assertAllowed(path, this.roots) })
    return true
  }

  async remove(path) {
    await this.unary('Remove', { path: assertAllowed(path, this.roots) })
    return true
  }

  async move(source, destination) {
    await this.unary('Move', {
      source: assertAllowed(source, this.roots),
      destination: assertAllowed(destination, this.roots),
    })
    return true
  }

  fileUrl(path, { cacheBust = true } = {}) {
    const user = usernameFor(path)
    const suffix = cacheBust ? `&cb=${Date.now()}` : ''
    return `${this.endpoint}/files?path=${encodeURIComponent(path)}&username=${user}${suffix}`
  }

  /** Read one sandbox file as bytes, following the gateway's 3-candidate URL ladder. */
  async readBytes(path, { maxBytes = 8 * 1024 * 1024, signal } = {}) {
    const target = assertAllowed(path, this.roots)
    const url = this.fileUrl(target)
    const res = await fetch(url, {
      signal,
      headers: this.headers({ Accept: '*/*', 'Cache-Control': 'no-cache' }),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new WorkBuddyError(`读取 ${target} 失败：HTTP ${res.status} ${text.slice(0, 160)}`, {
        status: res.status,
        reason: res.status === 404 ? 'not_found' : res.status === 401 || res.status === 403 ? 'unauthorized' : 'cloud',
      })
    }
    const buffer = new Uint8Array(await res.arrayBuffer())
    if (buffer.length > maxBytes) {
      throw new WorkBuddyError(`${target} 有 ${humanBytes(buffer.length)}，超过本次读取上限 ${humanBytes(maxBytes)}`)
    }
    return buffer
  }

  /** Read one sandbox text file. */
  async readText(path, options = {}) {
    const buffer = await this.readBytes(path, options)
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer)
  }

  /** Write bytes to one sandbox file through the multipart `/files` endpoint. */
  async writeBytes(path, data, { filename } = {}) {
    const target = assertAllowed(path, this.roots)
    const name = filename || target.slice(target.lastIndexOf('/') + 1) || 'file'
    const form = new FormData()
    form.append('file', new Blob([data]), name)
    const user = usernameFor(target)
    const res = await fetch(`${this.endpoint}/files?path=${encodeURIComponent(target)}&username=${user}`, {
      method: 'POST',
      headers: this.headers({ Accept: '*/*' }),
      body: form,
    })
    const text = await res.text().catch(() => '')
    if (!res.ok) {
      throw new WorkBuddyError(`写入 ${target} 失败：HTTP ${res.status} ${text.slice(0, 160)}`, {
        status: res.status,
        reason: res.status === 404 ? 'not_found' : 'cloud',
      })
    }
    return target
  }

  /** Write UTF-8 text. */
  writeText(path, text) {
    return this.writeBytes(path, new TextEncoder().encode(String(text)))
  }

  /**
   * Run one `sh -c` command inside the sandbox and stream its frames.
   * @returns `{ stdout, stderr, exitCode, error, truncated }`.
   */
  async exec(command, { cwd, timeoutMs = 180000, signal, onChunk } = {}) {
    const workdir = str(cwd, this.cwd)
    const body = {
      process: { cmd: '/bin/sh', args: ['-c', String(command)], cwd: workdir },
      stdin: false,
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))
    const abortRelay = () => controller.abort()
    signal?.addEventListener?.('abort', abortRelay, { once: true })
    try {
      const res = await fetch(`${this.endpoint}/process.Process/Start`, {
        method: 'POST',
        signal: controller.signal,
        headers: this.headers({
          'Content-Type': STREAM_JSON,
          Accept: STREAM_JSON,
          'Connect-Protocol-Version': '1',
        }),
        body: encodeFrame(JSON.stringify(body)),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new WorkBuddyError(`命令启动失败：HTTP ${res.status} ${text.slice(0, 200)}`, {
          status: res.status,
          reason: res.status === 401 || res.status === 403 ? 'unauthorized' : 'cloud',
        })
      }
      const chunks = await readAllFrames(res, { onFrame: async payload => emitChunk(payload, onChunk) })
      const merged = mergeProcessFrames(chunks.frames)
      if (chunks.truncated) {
        merged.truncated = true
        merged.stdout += `\n\n[输出超过 ${humanBytes(MAX_RESPONSE_BYTES)}，后面的没有接收；用 head / sed -n / grep 缩小范围再看]`
      }
      return merged
    } catch (error) {
      if (error instanceof WorkBuddyError) throw error
      const aborted = controller.signal.aborted
      throw new WorkBuddyError(aborted
        ? `命令在 ${Math.round(timeoutMs / 1000)}s 后中止（或调用方取消）`
        : `命令执行失败：${error?.message ?? error}`, { reason: 'network' })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', abortRelay)
    }
  }

  /** Convenience: run a command and return trimmed stdout, throwing on failure. */
  async execText(command, options = {}) {
    const result = await this.exec(command, options)
    if (result.error) throw new WorkBuddyError(result.error)
    if (result.exitCode !== undefined && result.exitCode !== 0) {
      throw new WorkBuddyError(`命令退出码 ${result.exitCode}：${clip(result.stderr || result.stdout, 800)}`)
    }
    return result.stdout
  }
}

/**
 * Read a streamed Connect response frame by frame.
 * @returns `{ frames, truncated }` with the raw payloads in order.
 */
async function readAllFrames(res, { onFrame } = {}) {
  const frames = []
  let truncated = false
  const reader = res.body?.getReader?.()
  if (!reader) return { frames, truncated }
  let buffer = new Uint8Array(0)
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_RESPONSE_BYTES) {
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }
    const merged = new Uint8Array(buffer.length + value.length)
    merged.set(buffer, 0)
    merged.set(value, buffer.length)
    buffer = merged
    for (;;) {
      if (buffer.length < HEADER_SIZE) break
      const length = frameLength(buffer.subarray(0, HEADER_SIZE))
      if (length < 0 || length > MAX_FRAME_BYTES) {
        buffer = new Uint8Array(0)
        break
      }
      if (buffer.length < HEADER_SIZE + length) break
      const payload = buffer.subarray(HEADER_SIZE, HEADER_SIZE + length)
      frames.push(payload)
      buffer = buffer.subarray(HEADER_SIZE + length)
      await onFrame?.(payload)
    }
  }
  return { frames, truncated }
}

/** Emit stdout/stderr deltas of one frame to the optional chunk callback. */
function emitChunk(payload, onChunk) {
  if (typeof onChunk !== 'function') return
  try {
    const obj = JSON.parse(new TextDecoder().decode(payload))
    const data = obj?.event?.data
    if (!data) return
    const out = decodeB64(data.stdout)
    const err = decodeB64(data.stderr)
    if (out) onChunk(out, false)
    if (err) onChunk(err, true)
  } catch {
    // streaming display is cosmetic; the merged result reports real failures
  }
}

/** Map one ListDir entry to a flat descriptor. */
function toEntry(raw, dir) {
  if (!raw || typeof raw !== 'object') return null
  const name = str(raw.name) || (str(raw.path) ? str(raw.path).split('/').filter(Boolean).pop() : '')
  if (!name || name === '.' || name === '..' || name.includes('\\')) return null
  const rawPath = str(raw.path)
  const path = rawPath.startsWith('/') && !rawPath.includes('..') && rawPath.split('/').every(p => p !== '..')
    ? rawPath
    : dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
  return {
    name,
    path,
    dir: isDirectory(raw),
    size: num(raw.size, num(raw.bytes, 0)) ?? 0,
    modified: str(raw.modifiedTime) || str(raw.modifiedAt) || str(raw.mtime),
  }
}

/** Official classifier: type 1 / FILE_TYPE_FILE is a file, 2 / FILE_TYPE_DIR(ECTORY) a directory. */
function isDirectory(entry) {
  const type = entry.type
  if (typeof type === 'number' && type === 2) return true
  if (typeof type === 'string') {
    const upper = type.toUpperCase()
    if (upper === 'FILE_TYPE_DIR' || upper === 'FILE_TYPE_DIRECTORY' || upper === '2') return true
  }
  const text = String(entry.type ?? entry.kind ?? '').toLowerCase()
  if (text === 'dir' || text === 'directory' || text === 'folder') return true
  if (entry.isDir === true || entry.is_dir === true || entry.directory === true) return true
  const mode = num(entry.mode, 0) ?? 0
  return (mode & 0xf000) === 0x4000
}

function compareEntries(a, b) {
  if (a.dir !== b.dir) return a.dir ? -1 : 1
  return a.name.localeCompare(b.name)
}

export { sandboxPath }
