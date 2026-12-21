// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { TokenStore } from '../lib/token-store.js'

const DAY = 24 * 60 * 60 * 1000
const KEY = 'test:token-store'
const clone = value => value === undefined ? undefined : structuredClone(value)

function jwt(label, { ageDays = 0, remainingDays = 28 } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const payload = { iat: now - ageDays * DAY / 1000, exp: now + remainingDays * DAY / 1000 }
  return `${Buffer.from(JSON.stringify({ alg: 'none', label })).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.fixture`
}

function decode(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) } catch { return {} }
}

function pair(label, options = {}) {
  const accessToken = jwt(`${label}:access`, options)
  const refreshToken = jwt(`${label}:refresh`, { ...options, remainingDays: options.refreshDays ?? 30 })
  return {
    accessToken,
    refreshToken,
    tokenExp: decode(accessToken).exp,
    refreshExp: decode(refreshToken).exp,
    tokenDomain: 'fixture.workbuddy.invalid',
    lastTokenRefreshAt: 0,
  }
}

function record(state) {
  return {
    kind: 'grant',
    metadata: { fixture: 'preserve-envelope' },
    payload: {
      cookies: { fixture: 'not-a-cookie' },
      sessions: [{ id: 'fixture-session' }],
      bindings: { fixture: 'fixture-session' },
      unknown: { nested: ['keep', 1] },
      ...state,
    },
  }
}

/** A fake Host service: the entire async callback and commit share one exclusive queue. */
class Credentials {
  constructor(initial) {
    this.record = clone(initial)
    this.tail = Promise.resolve()
    this.inLock = false
    this.writes = 0
    this.calls = 0
    this.failWrites = 0
    this.failAfterCommit = 0
    this.failRead = false
    this.afterMutation = null
  }

  async readRecord(key) {
    assert.equal(key, KEY)
    if (this.failRead) throw new Error('fixture read failed')
    return clone(this.record)
  }

  modifyRecord(key, mutate) {
    assert.equal(key, KEY)
    const work = this.tail.then(async () => {
      assert.equal(this.inLock, false)
      this.inLock = true
      this.calls++
      try {
        const replacement = await mutate(clone(this.record))
        if (replacement !== undefined) {
          if (this.afterMutation) await this.afterMutation()
          if (this.failWrites > 0) {
            this.failWrites--
            throw new Error('fixture durable write failed')
          }
          this.record = clone(replacement)
          this.writes++
          if (this.failAfterCommit > 0) {
            this.failAfterCommit--
            throw new Error('fixture error after durable commit')
          }
        }
        return clone(this.record)
      } finally {
        this.inLock = false
      }
    })
    this.tail = work.then(() => undefined, () => undefined)
    return work
  }
}

/** No real fetch: a controlled remote fixture still verifies that I/O happens inside the lock. */
class Remote {
  constructor(credentials) {
    this.credentials = credentials
    this.calls = 0
    this.inputs = []
    this.barrier = null
    this.error = null
    this.mutateThenFail = false
  }

  async fetch(current) {
    assert.equal(this.credentials.inLock, true, 'remote refresh must be inside modifyRecord')
    this.calls++
    this.inputs.push(clone(current))
    if (this.barrier) await this.barrier
    if (this.error) throw this.error
    return { ...pair(`rotated-${this.calls}`), lastTokenRefreshAt: Date.now() }
  }
}

class FakeConsole {
  constructor(remote) {
    this.remote = remote
    this.cookies = { localFixture: 'unchanged' }
    this.sessions = [{ id: 'local-only' }]
    this.restoreTokenState({})
  }

  setToken(accessToken, refreshToken = '') {
    const access = decode(accessToken)
    const refresh = decode(refreshToken)
    this.accessToken = accessToken
    this.refreshToken = refreshToken
    this.tokenExp = access.exp ?? null
    this.refreshExp = refresh.exp ?? null
    this.tokenDomain = ''
    this.lastTokenRefreshAt = 0
  }

  restoreTokenState(payload) {
    this.accessToken = payload.accessToken || ''
    this.refreshToken = payload.refreshToken || ''
    this.tokenExp = payload.tokenExp ?? decode(this.accessToken).exp ?? null
    this.refreshExp = payload.refreshExp ?? decode(this.refreshToken).exp ?? null
    this.tokenDomain = payload.tokenDomain || ''
    this.lastTokenRefreshAt = payload.lastTokenRefreshAt || 0
  }

  tokenState() {
    const { accessToken, refreshToken, tokenExp, refreshExp, tokenDomain, lastTokenRefreshAt } = this
    return { accessToken, refreshToken, tokenExp, refreshExp, tokenDomain, lastTokenRefreshAt }
  }

  get tokenAlive() {
    return !!this.accessToken && (!this.tokenExp || this.tokenExp * 1000 > Date.now())
  }

  async refreshTokens() {
    const next = await this.remote.fetch(this.tokenState())
    this.restoreTokenState(next)
    if (this.remote.mutateThenFail) throw new Error('fixture rejected after mutation')
    return true
  }
}

function fixture(state = pair('old', { ageDays: 8 })) {
  const credentials = new Credentials(record(state))
  const remote = new Remote(credentials)
  const console_ = new FakeConsole(remote)
  const store = new TokenStore(console_, credentials, KEY)
  return { credentials, remote, console_, store }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('sync hydrates only token fields and never writes or changes cookies/sessions', async () => {
  const state = pair('stored')
  const { credentials, console_, store, remote } = fixture(state)
  const cookies = console_.cookies
  const sessions = console_.sessions
  assert.equal(await store.sync(), true)
  assert.deepEqual(console_.tokenState(), state)
  assert.equal(console_.cookies, cookies)
  assert.equal(console_.sessions, sessions)
  assert.equal(credentials.writes, 0)
  assert.equal(remote.calls, 0)
})

test('two instances sharing the Host lock perform exactly one overdue rotation', async () => {
  const { credentials, remote, store, console_ } = fixture()
  const secondConsole = new FakeConsole(remote)
  const second = new TokenStore(secondConsole, credentials, KEY)
  const unrelated = clone(credentials.record.payload)
  for (const key of Object.keys(console_.tokenState())) delete unrelated[key]
  assert.deepEqual(await Promise.all([store.ensure(), second.ensure()]), [true, true])
  assert.equal(remote.calls, 1)
  assert.equal(credentials.writes, 1)
  assert.deepEqual(credentials.record.metadata, { fixture: 'preserve-envelope' })
  assert.deepEqual(console_.tokenState(), secondConsole.tokenState())
  assert.equal(credentials.record.payload.refreshToken, console_.refreshToken)
  assert.equal(credentials.record.payload.accessToken, console_.accessToken)
  assert.ok(credentials.record.payload.lastTokenRefreshAt > 0)
  for (const [key, value] of Object.entries(unrelated)) assert.deepEqual(credentials.record.payload[key], value)
})

test('one instance has singleflight even for simultaneous forced calls', async () => {
  const { credentials, remote, store } = fixture()
  const gate = deferred()
  remote.barrier = gate.promise
  const first = store.ensure({ force: true })
  const second = store.ensure({ force: true })
  const third = store.ensure()
  assert.equal(first, second)
  assert.equal(first, third)
  gate.resolve()
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true])
  assert.equal(remote.calls, 1)
  assert.equal(credentials.calls, 1)
})

test('401 recovery uses a different stored access token without rotating again', async () => {
  const { credentials, remote, store, console_ } = fixture()
  await store.sync()
  const failedAccessToken = console_.accessToken
  const newer = pair('another-process')
  credentials.record = record(newer)
  assert.equal(await store.ensure({ force: true, failedAccessToken }), true)
  assert.deepEqual(console_.tokenState(), newer)
  assert.equal(remote.calls, 0)
  assert.equal(credentials.writes, 0)
})

test('a failed durable write keeps the rotated RT pending; immediate retry only flushes it', async () => {
  const { credentials, remote, store, console_ } = fixture()
  const old = clone(credentials.record)
  credentials.failWrites = 1
  assert.equal(await store.ensure(), false)
  assert.match(store.lastError.message, /durable write/)
  assert.equal(remote.calls, 1)
  assert.deepEqual(credentials.record, old)
  const pending = console_.tokenState()
  assert.notEqual(pending.refreshToken, old.payload.refreshToken)
  credentials.record.payload.cookies = { changedWhilePending: 'keep-latest' }
  credentials.record.payload.unknown = { revision: 2 }
  await store.sync()
  assert.deepEqual(console_.tokenState(), pending, 'sync must not reload the spent RT over pending state')
  assert.equal(await store.ensure(), true)
  assert.equal(remote.calls, 1)
  assert.equal(credentials.writes, 1)
  assert.equal(credentials.record.payload.refreshToken, pending.refreshToken)
  assert.deepEqual(credentials.record.payload.cookies, { changedWhilePending: 'keep-latest' })
  assert.deepEqual(credentials.record.payload.unknown, { revision: 2 })
  assert.deepEqual(console_.tokenState(), pending)
  assert.equal(store.lastError, null)
})

test('pending flush adopts another writer instead of overwriting its switched account', async () => {
  const { credentials, remote, store, console_ } = fixture()
  credentials.failWrites = 1
  assert.equal(await store.ensure(), false)
  const newer = pair('new-account')
  credentials.record = record(newer)
  assert.equal(await store.ensure({ force: true }), true)
  assert.deepEqual(console_.tokenState(), newer)
  assert.deepEqual(credentials.record.payload.accessToken, newer.accessToken)
  assert.equal(remote.calls, 1)
  assert.equal(credentials.writes, 0)
})

test('deleting or clearing a record defeats pending writes and never recreates a binding', async () => {
  for (const deleted of [true, false]) {
    const { credentials, remote, store, console_ } = fixture()
    credentials.failWrites = 1
    assert.equal(await store.ensure(), false)
    credentials.record = deleted ? undefined : record({ accessToken: '', refreshToken: '' })
    assert.equal(await store.ensure({ force: true }), false)
    assert.equal(console_.accessToken, '')
    assert.equal(console_.refreshToken, '')
    assert.equal(remote.calls, 1)
    assert.equal(credentials.writes, 0)
    assert.equal(await store.ensure(), false)
    assert.equal(remote.calls, 1)
  }
})

test('refresh rejection retains the existing pair and forces backoff for at least 60 seconds', async () => {
  const now = Date.now
  let clock = now()
  Date.now = () => clock
  try {
    const { credentials, remote, store, console_ } = fixture()
    const old = clone(credentials.record)
    remote.error = new Error('fixture refresh revoked')
    assert.equal(await store.ensure(), false)
    assert.match(store.lastError.message, /revoked/)
    assert.deepEqual(console_.tokenState(), old.payload && {
      accessToken: old.payload.accessToken,
      refreshToken: old.payload.refreshToken,
      tokenExp: old.payload.tokenExp,
      refreshExp: old.payload.refreshExp,
      tokenDomain: old.payload.tokenDomain,
      lastTokenRefreshAt: old.payload.lastTokenRefreshAt,
    })
    clock += 59_999
    assert.equal(await store.ensure({ force: true }), false)
    assert.equal(remote.calls, 1)
    assert.deepEqual(credentials.record, old)
    clock += 1
    remote.error = null
    assert.equal(await store.ensure({ force: true }), true)
    assert.equal(remote.calls, 2)
  } finally {
    Date.now = now
  }
})

test('a failed refresh that mutated the console restores the original pair', async () => {
  const { credentials, remote, store, console_ } = fixture()
  const old = clone(credentials.record)
  remote.mutateThenFail = true
  assert.equal(await store.ensure({ force: true }), false)
  assert.equal(console_.accessToken, old.payload.accessToken)
  assert.equal(console_.refreshToken, old.payload.refreshToken)
  assert.deepEqual(credentials.record, old)
})

test('bind switches accounts atomically, preserves payload and clears an omitted old RT', async () => {
  const { credentials, store, console_, remote } = fixture()
  await store.sync()
  const nextAccess = jwt('manual-account')
  assert.equal(await store.bind(nextAccess), true)
  assert.equal(console_.accessToken, nextAccess)
  assert.equal(console_.refreshToken, '')
  assert.equal(console_.refreshExp, null)
  assert.equal(console_.tokenDomain, '')
  assert.equal(credentials.record.payload.refreshToken, '')
  assert.equal(credentials.record.payload.lastTokenRefreshAt, 0)
  assert.deepEqual(credentials.record.payload.unknown, { nested: ['keep', 1] })
  assert.equal(remote.calls, 0)
})

test('bind queues behind ensure; a later ensure does not join the pre-bind flight', async () => {
  const { credentials, remote, store, console_ } = fixture()
  const gate = deferred()
  const entered = deferred()
  const originalFetch = remote.fetch.bind(remote)
  remote.fetch = async current => {
    entered.resolve()
    await gate.promise
    return originalFetch(current)
  }
  const first = store.ensure()
  await entered.promise
  const replacement = pair('switch')
  const binding = store.bind(replacement.accessToken, replacement.refreshToken)
  const after = store.ensure()
  assert.notEqual(first, after)
  gate.resolve()
  assert.deepEqual(await Promise.all([first, binding, after]), [true, true, true])
  assert.equal(remote.calls, 1)
  assert.equal(console_.accessToken, replacement.accessToken)
  assert.equal(credentials.record.payload.accessToken, replacement.accessToken)
  assert.equal(credentials.record.payload.refreshToken, replacement.refreshToken)
})

test('bind persistence failure rejects without losing the original in-memory pair', async () => {
  const { credentials, store, console_ } = fixture()
  await store.sync()
  const old = console_.tokenState()
  credentials.failWrites = 1
  await assert.rejects(store.bind(jwt('failed-switch')), /durable write/)
  assert.deepEqual(console_.tokenState(), old)
  assert.equal(credentials.record.payload.accessToken, old.accessToken)
})

test('rotation is due at seven days, AT <= three days, or RT <= seven days', async () => {
  const cases = [
    { label: 'fresh', ageDays: 1, remainingDays: 28, refreshDays: 30, expected: 0 },
    { label: 'weekly', ageDays: 7, remainingDays: 28, refreshDays: 30, expected: 1 },
    { label: 'near-access', ageDays: 1, remainingDays: 3, refreshDays: 30, expected: 1 },
    { label: 'near-refresh', ageDays: 1, remainingDays: 28, refreshDays: 7, expected: 1 },
    { label: 'expired-access', ageDays: 1, remainingDays: -1, refreshDays: 30, expected: 1 },
  ]
  for (const entry of cases) {
    const { remote, store } = fixture(pair(entry.label, entry))
    assert.equal(await store.ensure(), true, entry.label)
    assert.equal(remote.calls, entry.expected, entry.label)
  }
})

test('lastTokenRefreshAt takes precedence over an old JWT iat', async () => {
  const state = { ...pair('recently-rotated', { ageDays: 10 }), lastTokenRefreshAt: Date.now() }
  const { credentials, remote, store } = fixture(state)
  assert.equal(await store.ensure(), true)
  assert.equal(remote.calls, 0)
  assert.equal(credentials.writes, 0)
})

test('an unbound record is not created by sync/ensure, even when console has an old pair', async () => {
  const { credentials, remote, store, console_ } = fixture()
  console_.setToken(jwt('stale-memory'), jwt('stale-refresh'))
  credentials.record = undefined
  assert.equal(await store.ensure({ force: true }), false)
  assert.equal(console_.accessToken, '')
  assert.equal(credentials.record, undefined)
  assert.equal(remote.calls, 0)
  assert.equal(credentials.writes, 0)
  assert.equal(await store.sync(), false)
  assert.equal(credentials.writes, 0)
})

test('read failure preserves the existing in-memory pair', async () => {
  const { credentials, store, console_ } = fixture()
  await store.sync()
  const before = console_.tokenState()
  credentials.failRead = true
  assert.equal(await store.sync(), false)
  assert.deepEqual(console_.tokenState(), before)
  assert.match(store.lastError.message, /read failed/)
})

test('two concurrent 401 recoveries spend their failed access token pair only once', async () => {
  const { credentials, remote, store, console_ } = fixture()
  const secondConsole = new FakeConsole(remote)
  const second = new TokenStore(secondConsole, credentials, KEY)
  await Promise.all([store.sync(), second.sync()])
  const failedAccessToken = console_.accessToken
  const gate = deferred()
  remote.barrier = gate.promise
  const first = store.ensure({ force: true, failedAccessToken })
  const other = second.ensure({ force: true, failedAccessToken })
  gate.resolve()
  assert.deepEqual(await Promise.all([first, other]), [true, true])
  assert.equal(remote.calls, 1)
  assert.equal(credentials.writes, 1)
  assert.equal(secondConsole.accessToken, console_.accessToken)
  assert.equal(secondConsole.refreshToken, console_.refreshToken)
})

test('an error reported after durable commit adopts the saved pending pair without another refresh', async () => {
  const { credentials, remote, store, console_ } = fixture()
  credentials.failAfterCommit = 1
  assert.equal(await store.ensure(), false)
  const pending = console_.tokenState()
  assert.equal(credentials.record.payload.refreshToken, pending.refreshToken)
  assert.equal(await store.ensure({ force: true }), true)
  assert.equal(remote.calls, 1)
  assert.equal(credentials.writes, 1)
  assert.deepEqual(console_.tokenState(), pending)
  assert.equal(store.lastError, null)
})

test('refreshTokens returning false also preserves a previously bound pair', async () => {
  const { credentials, store, console_ } = fixture()
  await store.sync()
  const before = console_.tokenState()
  console_.refreshTokens = async () => {
    assert.equal(credentials.inLock, true)
    console_.restoreTokenState({})
    return false
  }
  assert.equal(await store.ensure({ force: true }), false)
  assert.deepEqual(console_.tokenState(), before)
  assert.equal(credentials.writes, 0)
  assert.match(store.lastError.message, /did not succeed/)
})

test('only an explicit nonempty bind creates an absent grant record', async () => {
  const { credentials, store, console_ } = fixture()
  credentials.record = undefined
  assert.equal(await store.bind(''), false)
  assert.equal(credentials.record, undefined)
  assert.equal(credentials.writes, 0)
  const next = pair('first-binding')
  assert.equal(await store.bind(next.accessToken, next.refreshToken), true)
  assert.equal(credentials.record.kind, 'grant')
  assert.equal(credentials.record.payload.accessToken, next.accessToken)
  assert.equal(credentials.record.payload.refreshToken, next.refreshToken)
  assert.equal(console_.accessToken, next.accessToken)
  assert.equal(credentials.writes, 1)
})
