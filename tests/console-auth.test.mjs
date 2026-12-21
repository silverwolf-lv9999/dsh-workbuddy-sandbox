// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { WorkBuddyConsole } from '../lib/console.js'
import { WorkBuddyError } from '../lib/net.js'
import { TokenStore } from '../lib/token-store.js'

const DAY = 24 * 60 * 60 * 1000
const KEY = 'fixture:console-auth'
const REFRESH_URL = 'https://copilot.tencent.com/v2/plugin/auth/token/refresh'
const clone = value => value === undefined ? undefined : structuredClone(value)

function token(label, { sub = 'fixture-user', ageDays = 0, remainingDays = 28 } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'none', typ: 'JWT' }
  const payload = {
    sub, jti: label,
    iss: 'https://www.workbuddy.cn/auth/realms/copilot',
    iat: now - ageDays * DAY / 1000,
    exp: now + remainingDays * DAY / 1000,
  }
  return `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.fixture`
}

function pair(label, options = {}) {
  const accessToken = token(`${label}:access`, options)
  const refreshToken = token(`${label}:refresh`, { ...options, remainingDays: options.refreshDays ?? 30 })
  return {
    accessToken, refreshToken,
    tokenExp: WorkBuddyConsole.jwtExp(accessToken),
    refreshExp: WorkBuddyConsole.jwtExp(refreshToken),
    tokenDomain: 'www.workbuddy.cn',
    lastTokenRefreshAt: 0,
  }
}

function tokenResponse(state, { snake = false, wrapped = true, domain = state.tokenDomain } = {}) {
  const fields = snake ? {
    access_token: state.accessToken, refresh_token: state.refreshToken,
    expires_in: 28 * DAY / 1000, refresh_expires_in: 30 * DAY / 1000,
    token_type: 'Bearer', session_state: 'fixture-session-state', domain,
  } : {
    accessToken: state.accessToken, refreshToken: state.refreshToken,
    expiresIn: 28 * DAY / 1000, refreshExpiresIn: 30 * DAY / 1000,
    tokenType: 'Bearer', sessionState: 'fixture-session-state', domain,
  }
  return wrapped ? { code: 0, msg: 'OK', data: fields } : fields
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function logger() {
  const lines = []
  const result = { lines }
  for (const name of ['info', 'warn', 'error', 'debug']) result[name] = (...args) => lines.push(args.map(String).join(' '))
  return result
}

/** Each top-level test runs serially and installs a fail-closed fetch mock. */
function authTest(name, run) {
  test(name, { concurrency: false }, async t => {
    const previous = globalThis.fetch
    globalThis.fetch = async () => { throw new Error('Unexpected fixture fetch: real network is disabled') }
    t.after(() => { globalThis.fetch = previous })
    await run(t)
  })
}

function makeConsole(state = pair('old'), options = {}) {
  const log = logger()
  return { console_: new WorkBuddyConsole(log, { ...options, ...state }), log }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

/** The entire async callback, remote refresh included, is protected by one shared queue. */
class Credentials {
  constructor(state) {
    this.record = state === undefined ? undefined : {
      kind: 'grant',
      payload: { cookies: { fixture: 'keep' }, sessions: [{ id: 'fixture' }], custom: { keep: true }, ...state },
    }
    this.tail = Promise.resolve()
    this.inLock = false
    this.writes = 0
    this.failWrites = 0
    this.afterMutation = null
  }

  async readRecord(key) {
    assert.equal(key, KEY)
    return clone(this.record)
  }

  modifyRecord(key, mutate) {
    assert.equal(key, KEY)
    const work = this.tail.then(async () => {
      assert.equal(this.inLock, false)
      this.inLock = true
      try {
        const next = await mutate(clone(this.record))
        if (this.afterMutation) await this.afterMutation(next)
        if (next !== undefined) {
          if (this.failWrites > 0) {
            this.failWrites--
            throw new Error('fixture persistence failure')
          }
          this.record = clone(next)
          this.writes++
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

function wire(console_, credentials) {
  const store = new TokenStore(console_, credentials, KEY)
  console_.ensureTokens = options => store.ensure(options)
  console_.persistTokens = (access, refresh) => store.bind(access, refresh)
  return store
}

function privateError(error, state, log) {
  assert.ok(error instanceof WorkBuddyError)
  const exposed = [String(error), error.stack, ...log.lines].join('\n')
  assert.equal(exposed.includes(state.accessToken), false, 'error/log must not expose AT')
  assert.equal(exposed.includes(state.refreshToken), false, 'error/log must not expose RT')
  return true
}

authTest('refreshTokens uses the fixed gateway, exact JSON/headers and manual redirects', async () => {
  const old = pair('fixed-endpoint-old', { ageDays: 8, remainingDays: 1, refreshDays: 4 })
  const next = pair('fixed-endpoint-new')
  const { console_ } = makeConsole(old, { baseUrl: 'https://fixture.workbuddy.invalid', cookies: { fixture: 'cookie' } })
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options })
    assert.equal(String(url), REFRESH_URL)
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'manual')
    assert.equal(options.body, '{}')
    assert.ok(options.signal instanceof AbortSignal)
    const headers = new Headers(options.headers)
    assert.equal(headers.get('Accept'), 'application/json')
    assert.equal(headers.get('Content-Type'), 'application/json')
    assert.equal(headers.get('Authorization'), `Bearer ${old.accessToken}`)
    assert.equal(headers.get('X-Refresh-Token'), old.refreshToken)
    assert.equal(headers.get('X-Domain'), 'www.workbuddy.cn')
    assert.equal(headers.get('X-Auth-Refresh-Source'), 'plugin')
    assert.equal(headers.get('X-Product'), 'SaaS')
    assert.equal(headers.get('X-User-Id'), 'fixture-user')
    assert.equal(headers.get('X-Requested-With'), 'XMLHttpRequest')
    assert.equal(headers.get('Origin'), 'https://fixture.workbuddy.invalid')
    assert.equal(headers.get('User-Agent'), console_.userAgent)
    assert.equal(headers.get('Cookie'), null)
    return json(tokenResponse(next, { domain: 'rotated.fixture.invalid' }))
  }
  const before = Date.now()
  assert.equal(await console_.refreshTokens(), true)
  const after = Date.now()
  assert.equal(calls.length, 1)
  assert.equal(console_.accessToken, next.accessToken)
  assert.equal(console_.refreshToken, next.refreshToken)
  assert.equal(console_.tokenExp, next.tokenExp)
  assert.equal(console_.refreshExp, next.refreshExp)
  assert.equal(console_.tokenDomain, 'rotated.fixture.invalid')
  assert.ok(console_.lastTokenRefreshAt >= before && console_.lastTokenRefreshAt <= after)
  assert.ok(console_.tokenExp > old.tokenExp)
  assert.ok(console_.refreshExp > old.refreshExp)
})

authTest('refreshTokens accepts wrapped and direct snake_case token responses', async () => {
  for (const wrapped of [true, false]) {
    const old = pair(`snake-old-${wrapped}`)
    const next = pair(`snake-new-${wrapped}`)
    const { console_ } = makeConsole(old)
    globalThis.fetch = async () => json(tokenResponse(next, { snake: true, wrapped }))
    assert.equal(await console_.refreshTokens(), true)
    assert.equal(console_.accessToken, next.accessToken)
    assert.equal(console_.refreshToken, next.refreshToken)
    assert.equal(console_.tokenExp, next.tokenExp)
    assert.equal(console_.refreshExp, next.refreshExp)
  }
})

authTest('opaque tokens get expiry metadata from camelCase or snake_case durations', async () => {
  for (const snake of [false, true]) {
    const { console_ } = makeConsole(pair(`opaque-old-${snake}`))
    const fields = snake
      ? { access_token: 'fixture-opaque-at', refresh_token: 'fixture-opaque-rt', expires_in: 3600, refresh_expires_in: 7200 }
      : { accessToken: 'fixture-opaque-at', refreshToken: 'fixture-opaque-rt', expiresIn: 3600, refreshExpiresIn: 7200 }
    globalThis.fetch = async () => json({ code: 0, data: fields })
    const before = Math.floor(Date.now() / 1000)
    assert.equal(await console_.refreshTokens(), true)
    const after = Math.floor(Date.now() / 1000)
    assert.ok(console_.tokenExp >= before + 3600 && console_.tokenExp <= after + 3600)
    assert.ok(console_.refreshExp >= before + 7200 && console_.refreshExp <= after + 7200)
  }
})

authTest('missing AT or RT declines refresh without making a network request', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error('must not fetch') }
  for (const state of [{ accessToken: '', refreshToken: '' }, { accessToken: token('only-at'), refreshToken: '' }, { accessToken: '', refreshToken: token('only-rt') }]) {
    const { console_ } = makeConsole(state)
    const before = console_.tokenState()
    assert.equal(await console_.refreshTokens(), false)
    assert.deepEqual(console_.tokenState(), before)
  }
  assert.equal(calls, 0)
})

authTest('HTTP and business errors preserve the full old pair and redact server messages', async () => {
  for (const status of [400, 401, 403, 500, 200]) {
    const old = pair(`failure-${status}`)
    const { console_, log } = makeConsole(old)
    const before = console_.tokenState()
    globalThis.fetch = async () => json({ code: status === 200 ? 11217 : 10001, msg: `${old.accessToken} ${old.refreshToken}` }, status)
    await assert.rejects(console_.refreshTokens(), error => privateError(error, old, log))
    assert.deepEqual(console_.tokenState(), before)
  }
})

authTest('network errors preserve the pair and do not echo an underlying token-bearing error', async () => {
  const old = pair('network-failure')
  const { console_, log } = makeConsole(old)
  const before = console_.tokenState()
  globalThis.fetch = async () => { throw new Error(`fixture network ${old.accessToken} ${old.refreshToken}`) }
  await assert.rejects(console_.refreshTokens(), error => {
    assert.equal(error.reason, 'network')
    return privateError(error, old, log)
  })
  assert.deepEqual(console_.tokenState(), before)
})

authTest('redirect responses are not followed and leave the previous pair intact', async () => {
  const old = pair('redirect-failure')
  const { console_, log } = makeConsole(old)
  let calls = 0
  globalThis.fetch = async (url, options) => {
    calls++
    assert.equal(String(url), REFRESH_URL)
    assert.equal(options.redirect, 'manual')
    return new Response('', { status: 302, headers: { Location: 'https://redirect.fixture.invalid/login' } })
  }
  await assert.rejects(console_.refreshTokens(), error => privateError(error, old, log))
  assert.equal(calls, 1)
  assert.deepEqual(console_.tokenState(), old)
})

authTest('malformed/incomplete responses and identity changes never partially replace a pair', async () => {
  for (const kind of ['invalid-json', 'missing-rt', 'different-user']) {
    const old = pair(`invalid-${kind}`)
    const { console_, log } = makeConsole(old)
    const before = console_.tokenState()
    globalThis.fetch = async () => {
      if (kind === 'invalid-json') return new Response(`${old.accessToken} ${old.refreshToken}`, { status: 200 })
      if (kind === 'missing-rt') return json({ code: 0, data: { accessToken: token('replacement-only') } })
      return json(tokenResponse(pair('different-identity', { sub: 'another-fixture-user' })))
    }
    await assert.rejects(console_.refreshTokens(), error => privateError(error, old, log))
    assert.deepEqual(console_.tokenState(), before)
  }
})

authTest('export/import round-trips every exported field and all six token metadata fields', async () => {
  const state = { ...pair('round-trip'), tokenDomain: 'saved.fixture.invalid', lastTokenRefreshAt: Date.now() - 1234 }
  const { console_: source } = makeConsole(state, { baseUrl: 'https://roundtrip.fixture.invalid', cookies: { fixture: 'cookie' } })
  source.sessions = [{ id: 'fixture-session', link: 'https://sandbox.fixture.invalid/acp', token: 'fixture-access-point', cwd: '/workspace', createdAt: 123 }]
  const exported = source.exportState()
  assert.deepEqual(Object.keys(source.tokenState()).sort(), ['accessToken', 'refreshToken', 'tokenExp', 'refreshExp', 'tokenDomain', 'lastTokenRefreshAt'].sort())
  const { console_: target } = makeConsole({})
  target.importState(clone(exported))
  assert.deepEqual(target.tokenState(), source.tokenState())
  assert.deepEqual(target.exportState(), exported)
})

authTest('call with a real TokenStore rotates a due pair before sending the console request', async () => {
  const old = pair('proactive-old', { ageDays: 8 })
  const next = pair('proactive-new')
  const { console_ } = makeConsole(old)
  const credentials = new Credentials(old)
  const store = wire(console_, credentials)
  const events = []
  globalThis.fetch = async (url, options) => {
    if (String(url) === REFRESH_URL) {
      assert.equal(credentials.inLock, true)
      events.push('refresh')
      return json(tokenResponse(next))
    }
    events.push('console')
    assert.equal(String(url), `${console_.baseUrl}/console/fixture`)
    assert.equal(new Headers(options.headers).get('Authorization'), `Bearer ${next.accessToken}`)
    assert.equal(credentials.record.payload.refreshToken, next.refreshToken, 'rotated RT must be saved before business request')
    assert.equal(credentials.writes, 1)
    return json({ code: 0, data: { fixture: 'ok' } })
  }
  assert.deepEqual(await console_.call('GET', '/console/fixture'), { fixture: 'ok' })
  assert.deepEqual(events, ['refresh', 'console'])
  assert.equal(store.lastError, null)
  assert.deepEqual(credentials.record.payload.custom, { keep: true })
})

authTest('a 401 forces one refresh and replays the original method/path/body with the new AT', async () => {
  const old = pair('401-old')
  const next = pair('401-new')
  const { console_ } = makeConsole(old)
  const credentials = new Credentials(old)
  wire(console_, credentials)
  let rotations = 0
  const business = []
  globalThis.fetch = async (url, options) => {
    if (String(url) === REFRESH_URL) {
      rotations++
      assert.equal(credentials.inLock, true)
      assert.equal(new Headers(options.headers).get('X-Refresh-Token'), old.refreshToken)
      return json(tokenResponse(next))
    }
    business.push({ url: String(url), method: options.method, body: options.body, auth: new Headers(options.headers).get('Authorization') })
    return business.length === 1 ? json({ code: 401, msg: 'fixture expired' }, 401) : json({ code: 0, data: { done: true } })
  }
  assert.deepEqual(await console_.call('POST', '/console/fixture?attempt=one', { body: { fixture: 'body' } }), { done: true })
  assert.equal(rotations, 1)
  assert.equal(business.length, 2)
  assert.equal(business[0].auth, `Bearer ${old.accessToken}`)
  assert.equal(business[1].auth, `Bearer ${next.accessToken}`)
  assert.deepEqual(business.map(({ auth, ...request }) => request), [
    { url: `${console_.baseUrl}/console/fixture?attempt=one`, method: 'POST', body: '{"fixture":"body"}' },
    { url: `${console_.baseUrl}/console/fixture?attempt=one`, method: 'POST', body: '{"fixture":"body"}' },
  ])
  assert.equal(credentials.writes, 1)
})

authTest('replayed 401 is returned without a second token refresh or a third request', async () => {
  const old = pair('persistent-401-old')
  const { console_ } = makeConsole(old)
  const credentials = new Credentials(old)
  wire(console_, credentials)
  let rotations = 0
  let requests = 0
  globalThis.fetch = async url => {
    if (String(url) === REFRESH_URL) {
      rotations++
      return json(tokenResponse(pair('persistent-401-new')))
    }
    requests++
    return json({ msg: 'fixture still denied' }, 401)
  }
  await assert.rejects(console_.call('GET', '/console/fixture'), error => error instanceof WorkBuddyError && error.status === 401)
  assert.equal(rotations, 1)
  assert.equal(requests, 2)
})

authTest('concurrent 401s from two real consoles consume the shared old RT exactly once', async () => {
  const old = pair('concurrent-401-old')
  const next = pair('concurrent-401-new')
  const credentials = new Credentials(old)
  const { console_: first } = makeConsole(old)
  const { console_: second } = makeConsole(old)
  wire(first, credentials)
  wire(second, credentials)
  const oldRequestsReady = deferred()
  let oldRequests = 0
  let newRequests = 0
  let rotations = 0
  globalThis.fetch = async (url, options) => {
    const headers = new Headers(options.headers)
    if (String(url) === REFRESH_URL) {
      assert.equal(credentials.inLock, true)
      assert.equal(headers.get('X-Refresh-Token'), old.refreshToken)
      rotations++
      return json(tokenResponse(next))
    }
    if (headers.get('Authorization') === `Bearer ${old.accessToken}`) {
      oldRequests++
      if (oldRequests === 2) oldRequestsReady.resolve()
      await oldRequestsReady.promise
      return json({ msg: 'fixture rejected old AT' }, 401)
    }
    assert.equal(headers.get('Authorization'), `Bearer ${next.accessToken}`)
    newRequests++
    return json({ code: 0, data: { done: true } })
  }
  assert.deepEqual(await Promise.all([first.call('GET', '/console/fixture'), second.call('GET', '/console/fixture')]), [{ done: true }, { done: true }])
  assert.equal(oldRequests, 2)
  assert.equal(newRequests, 2)
  assert.equal(rotations, 1)
  assert.equal(credentials.writes, 1)
  assert.equal(credentials.record.payload.refreshToken, next.refreshToken)
})

authTest('noRenew leaves a 401 unreplayed and skips forced refresh and cookie renewal', async () => {
  const old = pair('no-renew')
  const { console_ } = makeConsole(old, { cookies: { fixture: 'cookie' } })
  const credentials = new Credentials(old)
  wire(console_, credentials)
  let requests = 0
  let renewals = 0
  console_.renewSession = async () => { renewals++; return true }
  globalThis.fetch = async url => {
    assert.notEqual(String(url), REFRESH_URL)
    requests++
    return json({ msg: 'fixture expired' }, 401)
  }
  await assert.rejects(console_.call('GET', '/console/fixture', { noRenew: true }), error => error instanceof WorkBuddyError && error.status === 401)
  assert.equal(requests, 1)
  assert.equal(renewals, 0)
  assert.equal(credentials.writes, 0)
})

authTest('a forced 401 recovery queued behind an ordinary ensure still rotates the failed pair', async () => {
  const old = pair('force-during-ordinary-check')
  const next = pair('force-during-ordinary-check-new')
  const { console_ } = makeConsole(old)
  const credentials = new Credentials(old)
  const store = wire(console_, credentials)
  const lockEntered = deferred()
  const releaseLock = deferred()
  const blockingWriter = credentials.modifyRecord(KEY, async () => {
    lockEntered.resolve()
    await releaseLock.promise
    return undefined
  })
  await lockEntered.promise
  let rotations = 0
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), REFRESH_URL)
    assert.equal(credentials.inLock, true)
    assert.equal(new Headers(options.headers).get('X-Refresh-Token'), old.refreshToken)
    rotations++
    return json(tokenResponse(next))
  }
  const ordinary = store.ensure()
  const forced = store.ensure({ force: true, failedAccessToken: old.accessToken })
  assert.notEqual(ordinary, forced, 'recovery must run after, not join, an ordinary check')
  assert.equal(store.ensure(), forced, 'later ordinary requests join the new recovery flight')
  assert.equal(store.ensure({ force: true, failedAccessToken: old.accessToken }), forced)
  releaseLock.resolve()
  await blockingWriter
  assert.deepEqual(await Promise.all([ordinary, forced]), [true, true])
  assert.equal(rotations, 1, 'a normal no-op flight must not swallow the required forced rotation')
  assert.equal(console_.accessToken, next.accessToken)
  assert.equal(credentials.record.payload.refreshToken, next.refreshToken)
})

authTest('a recovery arriving after a normal no-op decision still gets a separate locked check', async () => {
  const old = pair('force-after-normal-decision')
  const next = pair('force-after-normal-decision-new')
  const { console_ } = makeConsole(old)
  const credentials = new Credentials(old)
  const store = wire(console_, credentials)
  const decided = deferred()
  const releaseCommit = deferred()
  credentials.afterMutation = async replacement => {
    assert.equal(replacement, undefined, 'ordinary check must already have decided not to refresh')
    credentials.afterMutation = null
    decided.resolve()
    await releaseCommit.promise
  }
  let rotations = 0
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), REFRESH_URL)
    assert.equal(new Headers(options.headers).get('X-Refresh-Token'), old.refreshToken)
    rotations++
    return json(tokenResponse(next))
  }
  const ordinary = store.ensure()
  await decided.promise
  const recovery = store.ensure({ failedAccessToken: old.accessToken })
  assert.notEqual(ordinary, recovery)
  releaseCommit.resolve()
  assert.deepEqual(await Promise.all([ordinary, recovery]), [true, true])
  assert.equal(rotations, 1)
  assert.equal(credentials.writes, 1)
  assert.equal(console_.accessToken, next.accessToken)
})

authTest('a forced 401 arriving while ordinary due refresh is in flight does not spend the new RT', async () => {
  const old = pair('force-during-normal-refresh', { ageDays: 8 })
  const next = pair('force-during-normal-refresh-new')
  const { console_ } = makeConsole(old)
  const credentials = new Credentials(old)
  const store = wire(console_, credentials)
  const refreshEntered = deferred()
  const releaseResponse = deferred()
  let rotations = 0
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), REFRESH_URL)
    assert.equal(credentials.inLock, true)
    assert.equal(new Headers(options.headers).get('X-Refresh-Token'), old.refreshToken)
    rotations++
    refreshEntered.resolve()
    await releaseResponse.promise
    return json(tokenResponse(next))
  }
  const ordinary = store.ensure()
  await refreshEntered.promise
  const recovery = store.ensure({ force: true, failedAccessToken: old.accessToken })
  assert.notEqual(ordinary, recovery)
  assert.equal(store.ensure({ force: true, failedAccessToken: old.accessToken }), recovery)
  releaseResponse.resolve()
  assert.deepEqual(await Promise.all([ordinary, recovery]), [true, true])
  assert.equal(rotations, 1, 'queued recovery adopts the pair refreshed by the earlier flight')
  assert.equal(credentials.writes, 1)
  assert.equal(console_.accessToken, next.accessToken)
  assert.equal(credentials.record.payload.refreshToken, next.refreshToken)
})

authTest('force without failedAccessToken captures the old AT before an ordinary rotation completes', async () => {
  const old = pair('force-implicit-failed-at', { ageDays: 8 })
  const next = pair('force-implicit-failed-at-new')
  const { console_ } = makeConsole(old)
  const credentials = new Credentials(old)
  const store = wire(console_, credentials)
  const refreshEntered = deferred()
  const releaseResponse = deferred()
  let rotations = 0
  globalThis.fetch = async url => {
    assert.equal(String(url), REFRESH_URL)
    rotations++
    refreshEntered.resolve()
    await releaseResponse.promise
    return json(tokenResponse(next))
  }
  const ordinary = store.ensure()
  await refreshEntered.promise
  const recovery = store.ensure({ force: true })
  assert.notEqual(ordinary, recovery)
  releaseResponse.resolve()
  assert.deepEqual(await Promise.all([ordinary, recovery]), [true, true])
  assert.equal(rotations, 1)
  assert.equal(credentials.writes, 1)
  assert.equal(console_.refreshToken, next.refreshToken)
})

function smsFixture({ failPersistence = false } = {}) {
  const minted = pair('sms-minted')
  const { console_, log } = makeConsole({})
  const credentials = new Credentials(undefined)
  credentials.failWrites = failPersistence ? 1 : 0
  const store = wire(console_, credentials)
  const events = []
  const chainCalls = []
  console_.authState = 'fixture-auth-state'
  console_.chain = async (url, options) => {
    const parsed = new URL(url)
    chainCalls.push({ url: parsed, options })
    if (parsed.pathname.endsWith('/phone/verify')) {
      events.push('sms-verify')
      assert.equal(options.method, 'POST')
      assert.equal(JSON.parse(options.body).sms_code, '123456')
      return { status: 200, body: JSON.stringify({ status: 'ready_to_login', ticket: 'fixture-ticket', nickname: 'fixture-nickname' }) }
    }
    assert.ok(parsed.pathname.endsWith('/finalize'))
    assert.equal(parsed.searchParams.get('ticket'), 'fixture-ticket')
    assert.equal(parsed.searchParams.get('response_type'), 'token', 'a consumed ticket must not be finalized a second time as code')
    events.push('finalize-token')
    return { status: 200, body: JSON.stringify({ access_token: minted.accessToken, refresh_token: minted.refreshToken }) }
  }
  console_.persistTokens = async (access, refresh) => {
    events.push('persist-start')
    assert.equal(access, minted.accessToken)
    assert.equal(refresh, minted.refreshToken)
    await store.bind(access, refresh)
    events.push('persist-done')
  }
  console_.verify = async () => {
    events.push('account-verify')
    assert.equal(credentials.record?.payload.accessToken, minted.accessToken)
    assert.equal(credentials.record?.payload.refreshToken, minted.refreshToken)
    return true
  }
  console_.renewSession = async () => { events.push('cookie-renew'); return false }
  return { console_, log, credentials, minted, events, chainCalls }
}

authTest('SMS token finalize persists through TokenStore before account verification', async () => {
  const { console_, credentials, minted, events, chainCalls } = smsFixture()
  assert.equal(await console_.submitCode('13800000000', '123456'), 'fixture-nickname')
  assert.deepEqual(events, ['sms-verify', 'finalize-token', 'persist-start', 'persist-done', 'account-verify'])
  assert.equal(chainCalls.length, 2)
  assert.equal(credentials.writes, 1)
  assert.equal(credentials.record.payload.refreshToken, minted.refreshToken)
  assert.equal(console_.tokenExp, minted.tokenExp)
  assert.equal(console_.refreshExp, minted.refreshExp)
})

authTest('SMS persistence failure never consumes the ticket with a second finalize or calls verify', async () => {
  const { console_, credentials, minted, events, chainCalls } = smsFixture({ failPersistence: true })
  await assert.rejects(console_.submitCode('13800000000', '123456'), /fixture persistence failure/)
  assert.deepEqual(events, ['sms-verify', 'finalize-token', 'persist-start'])
  assert.equal(chainCalls.length, 2)
  assert.equal(chainCalls.filter(call => call.url.pathname.endsWith('/finalize')).length, 1)
  assert.equal(credentials.writes, 0)
  assert.equal(credentials.record, undefined)
  assert.equal(console_.accessToken, minted.accessToken)
  assert.equal(console_.refreshToken, minted.refreshToken)
})
