// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

/**
 * ACP long connection to one WorkBuddy cloud session (SSE + JSON-RPC 2.0).
 *
 * Handshake: `GET {link}` (Accept: text/event-stream) answers with `Acp-Connection-Id`
 * (and sometimes `acp-session-token`); every later `POST {link}` must carry them.
 * A POST body may itself be `text/event-stream`, so both directions go through one
 * frame dispatcher. Server-initiated requests (AskUser / permission) are routed to
 * `onQuestion` when supplied, otherwise recorded for the caller to answer later.
 * @module lib/acp.js
 */

import { WorkBuddyError, clip, num, safeText, str } from './net.js'

const PROTOCOL_VERSION = 1

/** One live ACP connection to a cloud session. */
export class AcpConnection {
  /**
   * @param access - `{ link, token, acpSessionToken, conversationId, cwd }`.
   * @param common - `{ cookie, userAgent, logger, onQuestion }`.
   */
  constructor(access, common = {}) {
    this.link = str(access.link).replace(/^http:\/\//, 'https://').replace(/\/+$/, '')
    this.token = str(access.token)
    this.acpSessionToken = str(access.acpSessionToken)
    this.conversationId = str(access.conversationId)
    this.cwd = str(access.cwd, '/workspace')
    this.cookie = str(common.cookie)
    this.userAgent = str(common.userAgent)
    this.logger = common.logger
    this.onQuestion = common.onQuestion
    this.connectionId = ''
    this.nextId = 1
    /** @type {Map<number, {resolve: Function, reject: Function, timer: NodeJS.Timeout}>} */
    this.pending = new Map()
    /** @type {Array<object>} raw session/update payloads seen since the last prompt. */
    this.updates = []
    this.questions = []
    this.closed = false
    this.reader = null
    this.pump = null
  }

  headers(extra = {}) {
    const out = {
      Authorization: `Bearer ${this.token}`,
      'User-Agent': this.userAgent,
      ...extra,
    }
    if (this.connectionId) out['Acp-Connection-Id'] = this.connectionId
    if (this.acpSessionToken) out['acp-session-token'] = this.acpSessionToken
    if (this.cookie) out.Cookie = this.cookie
    return out
  }

  /**
   * Open the event stream and capture the connection id.
   * @returns the connection id.
   */
  async connect(signal) {
    if (this.connectionId) return this.connectionId
    const res = await fetch(this.link, {
      method: 'GET',
      redirect: 'follow',
      signal,
      headers: this.headers({ Accept: 'text/event-stream', 'Cache-Control': 'no-cache' }),
    })
    if (!res.ok) {
      const text = await safeText(res)
      throw new WorkBuddyError(`ACP 接入失败：HTTP ${res.status} ${text.slice(0, 200)}`, {
        status: res.status,
        reason: res.status === 401 || res.status === 403 ? 'unauthorized' : 'cloud',
      })
    }
    this.connectionId = str(res.headers.get('acp-connection-id'))
    this.acpSessionToken = this.acpSessionToken || str(res.headers.get('acp-session-token'))
    if (!this.connectionId) throw new WorkBuddyError('ACP 响应缺少 Acp-Connection-Id')
    this.pump = this.readStream(res).catch(error => {
      if (!this.closed) this.logger?.warn?.(`workbuddy: ACP stream ended: ${error?.message ?? error}`)
    })
    return this.connectionId
  }

  /** Parse an SSE (or concatenated JSON) body and dispatch every message. */
  async readStream(res) {
    const reader = res.body?.getReader?.()
    if (!reader) return
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let split
      while ((split = indexOfFrame(buffer)) !== -1) {
        const block = buffer.slice(0, split)
        buffer = buffer.slice(split + 2)
        this.handleSseBlock(block)
      }
      // Also accept a plain JSON / ndjson body (no blank-line framing).
      const trimmed = buffer.trim()
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        const cut = lastTopLevelObject(trimmed)
        if (cut > 0) {
          this.dispatch(trimmed.slice(0, cut))
          buffer = trimmed.slice(cut)
        }
      }
    }
    if (buffer.trim()) this.handleSseBlock(buffer)
  }

  handleSseBlock(block) {
    const data = block
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (data.trim()) this.dispatch(data)
  }

  /** Route one decoded JSON-RPC message: response, notification, or server request. */
  dispatch(text) {
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    const id = message.id
    if (id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const waiter = this.pending.get(Number(id))
      if (waiter !== undefined) {
        this.pending.delete(Number(id))
        clearTimeout(waiter.timer)
        if (message.error) waiter.reject(new WorkBuddyError(str(message.error.message) || JSON.stringify(message.error)))
        else waiter.resolve(message.result ?? {})
      }
      return
    }
    if (id !== undefined && message.method) {
      // Server-initiated request: AskUser / permission.
      void this.answerServerRequest(message)
      return
    }
    if (message.method === 'session/update') {
      const update = message.params?.update ?? message.params
      this.updates.push(update)
      return
    }
    if (message.method) this.updates.push({ sessionUpdate: message.method, ...message.params })
  }

  async answerServerRequest(message) {
    const options = (message.params?.options ?? []).map(option => ({
      id: str(option.optionId ?? option.id),
      label: str(option.name ?? option.label ?? option.optionId),
    })).filter(option => option.id)
    const question = {
      requestId: message.id,
      method: message.method,
      text: str(message.params?.title ?? message.params?.prompt ?? message.params?.message) || '云端 agent 需要你的选择',
      options,
      raw: message.params,
      answered: false,
    }
    const slot = this.questions.findIndex(item => item.requestId === message.id)
    if (slot >= 0) this.questions[slot] = question
    else this.questions.push(question)
    let answer = null
    if (typeof this.onQuestion === 'function') {
      try {
        answer = await this.onQuestion(question)
      } catch (error) {
        this.logger?.warn?.(`workbuddy: question handler failed: ${error?.message ?? error}`)
      }
    }
    // No answer means "leave it open": the official client also waits for the user, and
    // auto-picking the first option would silently accept a permission prompt.
    if (answer !== null && answer !== undefined && answer !== '') {
      const optionId = options.find(o => o.id === answer || o.label === answer)?.id ?? (answer === 'cancel' ? null : options[0]?.id)
      const payload = optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } }
      await this.raw({ jsonrpc: '2.0', id: message.id, ...payload }).catch(() => {})
      question.answered = true
    }
  }

  /** Send one JSON-RPC message; POST bodies may themselves stream SSE. */
  async raw(message) {
    const res = await fetch(this.link, {
      method: 'POST',
      redirect: 'follow',
      headers: this.headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }),
      body: JSON.stringify(message),
    })
    if (!res.ok) {
      const text = await safeText(res)
      throw new WorkBuddyError(`ACP POST 失败：HTTP ${res.status} ${text.slice(0, 200)}`, { status: res.status })
    }
    const type = str(res.headers.get('content-type'))
    if (type.includes('text/event-stream')) {
      const text = await safeText(res)
      for (const block of text.split(/\r?\n\r?\n/)) this.handleSseBlock(block)
      return
    }
    const text = await safeText(res)
    if (type.includes('json') && text.trim()) this.dispatch(text)
  }

  /** One request/response pair. */
  rpc(method, params, { timeoutMs = 60000 } = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new WorkBuddyError(`ACP ${method} 超时（${Math.round(timeoutMs / 1000)}s）`))
      }, Math.max(1000, timeoutMs))
      this.pending.set(id, { resolve, reject, timer })
      this.raw({ jsonrpc: '2.0', id, method, params }).catch(error => {
        const waiter = this.pending.get(id)
        if (waiter !== undefined) {
          this.pending.delete(id)
          clearTimeout(waiter.timer)
          reject(error)
        }
      })
    })
  }

  notify(method, params) {
    return this.raw({ jsonrpc: '2.0', method, params }).catch(error => {
      this.logger?.warn?.(`workbuddy: ACP notify ${method} failed: ${error?.message ?? error}`)
    })
  }

  /** initialize + session/load; remembers the advertised models. */
  async start(sessionId, signal) {
    await this.connect(signal)
    const init = await this.rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    }, { timeoutMs: 30000 })
    let loaded = {}
    try {
      loaded = await this.rpc('session/load', {
        sessionId,
        cwd: this.cwd,
        mcpServers: [],
      }, { timeoutMs: 180000 })
    } catch (error) {
      this.logger?.warn?.(`workbuddy: session/load failed: ${error?.message ?? error}`)
    }
    this.capabilities = init?.capabilities ?? {}
    this.availableModels = extractModels(loaded)
    this.currentModel = str(loaded?.models?.currentModelId)
    return { capabilities: this.capabilities, availableModels: this.availableModels, currentModel: this.currentModel }
  }

  /**
   * Send one prompt and wait for the turn.
   * @returns `{ stopReason, text, thoughts, toolCalls, questions, updates }`.
   */
  async prompt(sessionId, text, { model, signal, timeoutMs = 300000, onDelta } = {}) {
    this.updates = []
    const meta = { 'codebuddy.ai': { conversationId: this.conversationId } }
    if (model) meta['codebuddy.ai'].model = model
    const params = {
      sessionId,
      cwd: this.cwd,
      mcpServers: [],
      prompt: [{ type: 'text', text: String(text) }],
      _meta: meta,
    }
    if (model) params.prompt[0]._meta = { 'codebuddy.ai': { model } }
    const watcher = this.watchTurn({ timeoutMs, signal, onDelta })
    const rpcPromise = this.rpc('session/prompt', params, { timeoutMs: timeoutMs + 5000 })
      .then(result => ({ kind: 'result', value: result }))
      .catch(error => ({ kind: 'error', value: error }))
    const outcome = await Promise.race([rpcPromise, watcher.promise])
    watcher.stop()
    if (outcome.kind === 'error') throw outcome.value
    const result = outcome.kind === 'result' ? outcome.value : {}
    const reduced = reduceUpdates(this.updates)
    return {
      stopReason: str(result?.stopReason) || reduced.stopReason || 'end_turn',
      text: reduced.text || str(result?.output?.text),
      thoughts: reduced.thoughts,
      toolCalls: reduced.toolCalls,
      questions: this.questions.slice(),
      updates: this.updates.length,
      usage: result?.usage ?? result?._meta?.usage ?? null,
    }
  }

  /** Observe completion signals that arrive on the stream instead of the POST response. */
  watchTurn({ timeoutMs, signal, onDelta }) {
    let resolveFn
    const promise = new Promise(resolve => {
      resolveFn = resolve
    })
    let settled = false
    let interval
    let deadline
    let abortHandler
    const finish = value => {
      if (settled) return
      settled = true
      clearInterval(interval)
      clearTimeout(deadline)
      if (abortHandler !== undefined) signal?.removeEventListener?.('abort', abortHandler)
      resolveFn(value)
    }
    let seen = 0
    let text = ''
    let lastChange = Date.now()
    interval = setInterval(() => {
      const updates = this.updates
      if (updates.length !== seen) {
        lastChange = Date.now()
        for (let i = seen; i < updates.length; i++) {
          const update = updates[i]
          const kind = str(update?.sessionUpdate)
          const chunk = str(update?.content?.text)
          if (kind === 'agent_message_chunk' && chunk) {
            text += chunk
            onDelta?.(chunk, false)
          } else if (kind === 'agent_thought_chunk' && chunk) {
            onDelta?.(chunk, true)
          } else if (kind === 'end_turn') {
            finish({ kind: 'stream', value: { stopReason: 'end_turn', text } })
            return
          }
        }
        seen = updates.length
      }
      const idleMs = Math.min(timeoutMs, 180000)
      if (text !== '' && Date.now() - lastChange > idleMs) finish({ kind: 'stream', value: { stopReason: 'idle', text } })
    }, 250)
    deadline = setTimeout(() => finish({ kind: 'stream', value: { stopReason: 'timeout', text } }), timeoutMs)
    abortHandler = () => finish({ kind: 'error', value: new WorkBuddyError('ACP prompt 已取消') })
    signal?.addEventListener?.('abort', abortHandler, { once: true })
    return { promise, stop: () => finish({ kind: 'settled' }) }
  }

  /** Interrupt the in-flight turn. */
  cancel(sessionId) {
    return this.notify('session/cancel', { sessionId })
  }

  /** Switch the model for later turns. */
  setModel(sessionId, modelId) {
    return this.rpc('session/set_model', { sessionId, modelId })
  }

  /** Answer an AskUser / permission request outside the automatic path. */
  resolveInterruption(sessionId, { requestId, toolCallId, optionId, answer }) {
    const message = {
      jsonrpc: '2.0',
      method: '_codebuddy.ai/resolveInterruption',
      params: { sessionId, requestId: str(requestId), toolCallId: str(toolCallId), optionId: str(optionId), answer: str(answer) },
    }
    return this.raw(message)
  }

  async close() {
    this.closed = true
    try {
      await this.reader?.cancel?.()
    } catch {
      // already gone
    }
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(new WorkBuddyError('ACP 连接已关闭'))
    }
    this.pending.clear()
    await this.pump?.catch?.(() => {})
  }
}

/** Fold session/update events into text / thoughts / tool calls. */
export function reduceUpdates(updates) {
  let text = ''
  let thoughts = ''
  let stopReason = ''
  const tools = new Map()
  for (const update of updates) {
    const kind = str(update?.sessionUpdate)
    const chunk = str(update?.content?.text) || (typeof update?.delta === 'string' ? update.delta : '')
    if (kind === 'agent_message_chunk') text += chunk
    else if (kind === 'agent_thought_chunk') thoughts += chunk
    else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = str(update.toolCallId) || `#${tools.size}`
      const previous = tools.get(id) ?? { id, title: '', status: '', raw: '' }
      tools.set(id, {
        id,
        title: str(update.title) || previous.title,
        status: str(update.status) || previous.status,
        raw: clip(JSON.stringify(update.rawInput ?? update.raw ?? ''), 400),
      })
    } else if (kind === 'session_info_update' || kind === 'state_update') {
      const status = str(update?.status) || str(update?.currentState) || str(update?._meta?.['codebuddy.ai/status'])
      if (/complete|end|idle|failed|cancel/i.test(status)) stopReason = status.toLowerCase()
    }
  }
  return { text, thoughts, stopReason, toolCalls: [...tools.values()] }
}

/** Models come from `models.availableModels` or the `_meta["codebuddy.ai"]` alias. */
export function extractModels(loaded) {
  const direct = loaded?.models?.availableModels
  const meta = loaded?.models?._meta?.['codebuddy.ai']?.availableModels
  const list = Array.isArray(direct) ? direct : Array.isArray(meta) ? meta : []
  return list.map(entry => ({
    id: str(entry?.id ?? entry?.modelId ?? entry),
    label: str(entry?.name ?? entry?.label ?? entry?.id),
    cost: str(entry?.credits ?? entry?.cost),
  })).filter(entry => entry.id)
}

/** Index of the first blank-line SSE separator (`\n\n`), or -1. */
function indexOfFrame(text) {
  const a = text.indexOf('\n\n')
  const b = text.indexOf('\r\n\r\n')
  if (a === -1) return b
  if (b === -1) return a
  return Math.min(a, b)
}

/** @returns the offset just past the first top-level JSON object, or -1. */
function lastTopLevelObject(text) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

export { num }
