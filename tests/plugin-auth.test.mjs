// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const jwt = (sub, ageDays, lifetimeDays, kind = 'Bearer') => {
  const iat = Math.floor(Date.now() / 1000 - ageDays * 86400)
  return `e30.${Buffer.from(JSON.stringify({ sub, typ: kind, iat, exp: iat + lifetimeDays * 86400 })).toString('base64url')}.fixture`
}
const json = (data, status = 200) => new Response(JSON.stringify({ code: 0, data }), { status, headers: { 'Content-Type': 'application/json' } })
const initial = () => ({ kind: 'grant', payload: {
  accessToken: jwt('test-user', 8, 28), refreshToken: jwt('test-user', 8, 30, 'Offline'),
  sessions: [{ id: 'owned-sandbox', link: 'https://sandbox.invalid', token: 'sandbox-fixture', cwd: '/workspace', createdAt: Date.now() }],
  bindings: { 'agent-fixture': 'owned-sandbox' }, keepalive: {}, cookies: {}, ownerMarker: { retained: true },
} })
async function harness(record) {
  let saved = record ? structuredClone(record) : undefined
  let tail = Promise.resolve()
  const definitions = new Map(), effects = [], intervals = new Set(), cleared = new Set(), listeners = new Map()
  const originalSet = globalThis.setInterval, originalClear = globalThis.clearInterval
  globalThis.setInterval = (fn, ms) => { const timer = { fn, ms, unref() {} }; intervals.add(timer); return timer }
  globalThis.clearInterval = timer => { cleared.add(timer) }
  const credentials = {
    readRecord: async () => saved && structuredClone(saved),
    modifyRecord: (_key, mutation) => {
      const task = tail.then(async () => {
        const next = await mutation(saved && structuredClone(saved))
        if (next !== undefined) saved = structuredClone(next)
        return saved && structuredClone(saved)
      })
      tail = task.catch(() => {})
      return task
    },
    deleteRecord: async () => { await tail; saved = undefined },
  }
  const ctx = {
    credentials, logger: { info() {}, warn() {} },
    tools: { register(def) { definitions.set(def.name, def); return () => definitions.delete(def.name) } },
    commands: { register() { return () => {} } },
    systemPrompt: { context() { return () => {} }, getContextOrder() { return 0 } },
    effect(fn) { effects.push(fn()) }, on(name, fn) { listeners.set(name, fn) },
  }
  try { await apply(ctx, {}) }
  catch (error) { globalThis.setInterval = originalSet; globalThis.clearInterval = originalClear; throw error }
  return {
    get record() { return saved && structuredClone(saved) }, intervals, cleared,
    call: async args => (await definitions.get('wb_auth').execute(args, {})).text,
    async dispose() { for (const dispose of effects.reverse()) await dispose?.(); globalThis.setInterval = originalSet; globalThis.clearInterval = originalClear },
  }
}

test('plugin startup rotates an overdue pair; ordinary state save retains it and every sandbox binding', async () => {
  const originalFetch = globalThis.fetch
  const before = initial(), access = jwt('test-user', 0, 28), refresh = jwt('test-user', 0, 30, 'Offline')
  let refreshCalls = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes('/token/refresh')) { refreshCalls++; return json({ accessToken: access, refreshToken: refresh, domain: 'www.workbuddy.cn' }) }
    return json({})
  }
  let h
  try {
    h = await harness(before)
    assert.equal(refreshCalls, 1)
    assert.equal(h.record.payload.accessToken, access)
    assert.equal(h.record.payload.refreshToken, refresh)
    assert.deepEqual(h.record.payload.sessions, before.payload.sessions)
    assert.deepEqual(h.record.payload.bindings, before.payload.bindings)
    assert.deepEqual(h.record.payload.ownerMarker, before.payload.ownerMarker)
    await h.call({ action: 'ua', userAgent: 'fixture-UA' })
    assert.equal(h.record.payload.refreshToken, refresh)
    assert.ok(h.record.payload.lastTokenRefreshAt > 0)
    const status = await h.call({ action: 'status' })
    assert.match(status, /已启用/)
    assert.match(status, /最近续期/)
    assert.match(status, /登录态\s+有效/)
    assert.match(status, new RegExp(new Date(h.record.payload.tokenExp * 1000).toISOString().replace(/[.]/g, '\\.')))
    assert.equal(refreshCalls, 1)
    assert.equal([...h.intervals].filter(timer => timer.ms === 3600000).length, 1)
  } finally { await h?.dispose(); globalThis.fetch = originalFetch }
  assert.equal(h.cleared.size, h.intervals.size)
})

test('manual access-token import clears old refresh token and survives ordinary state saves', async () => {
  const originalFetch = globalThis.fetch
  const before = initial(); before.payload.accessToken = jwt('first-user', 0, 28); before.payload.refreshToken = jwt('first-user', 0, 30, 'Offline')
  globalThis.fetch = async () => json({})
  let h
  try {
    h = await harness(before)
    const imported = jwt('second-user', 0, 28)
    assert.match(await h.call({ action: 'token', token: imported }), /已绑定/)
    assert.equal(h.record.payload.accessToken, imported)
    assert.equal(h.record.payload.refreshToken, '')
    assert.equal(h.record.payload.refreshExp, null)
    assert.equal(h.record.payload.lastTokenRefreshAt, 0)
  } finally { await h?.dispose(); globalThis.fetch = originalFetch }
})

test('clearing credentials prevents subsequent passive state saves and timers from resurrecting them', async () => {
  const originalFetch = globalThis.fetch
  const before = initial(); before.payload.accessToken = jwt('test-user', 0, 28); before.payload.refreshToken = jwt('test-user', 0, 30, 'Offline')
  globalThis.fetch = async () => json({})
  let h
  try {
    h = await harness(before)
    assert.match(await h.call({ action: 'clear' }), /已清空/)
    assert.equal(h.record, undefined)
    await h.call({ action: 'ua', userAgent: 'after-clear' })
    await h.call({ action: 'status' })
    assert.equal(h.record, undefined)
  } finally { await h?.dispose(); globalThis.fetch = originalFetch }
})

test('a transient refresh failure preserves the grant and usable login, status reports the renewal error', async () => {
  const originalFetch = globalThis.fetch
  const before = initial()
  let refreshCalls = 0
  globalThis.fetch = async url => {
    if (String(url).includes('/token/refresh')) { refreshCalls++; throw new Error('fixture network outage') }
    return json({})
  }
  let h
  try {
    h = await harness(before)
    const status = await h.call({ action: 'status' })
    assert.match(status, /续期结果/)
    assert.match(status, /登录态\s+有效/)
    assert.equal(h.record.payload.accessToken, before.payload.accessToken)
    assert.equal(h.record.payload.refreshToken, before.payload.refreshToken)
    assert.equal(refreshCalls, 1)
  } finally { await h?.dispose(); globalThis.fetch = originalFetch }
})
