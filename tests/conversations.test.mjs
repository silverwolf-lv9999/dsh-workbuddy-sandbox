// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkBuddyConsole } from '../lib/console.js'
import { WorkBuddyError } from '../lib/net.js'

/**
 * The console reads the conversation title from `name` but writes it as `title`, so the
 * summary mapping is the one place a silent regression would blank every listing.
 */

function token(label) {
  return `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}`
    + `.${Buffer.from(JSON.stringify({ sub: 'fixture', exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url')}`
    + `.fixture`
}

function logger() {
  const result = { lines: [] }
  for (const name of ['info', 'warn', 'error', 'debug']) result[name] = (...args) => result.lines.push(args.map(String).join(' '))
  return result
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function makeConsole() {
  const console_ = new WorkBuddyConsole(logger(), { baseUrl: 'https://fixture.workbuddy.invalid' })
  console_.setToken(token('fixture'))
  return console_
}

/** Serial fetch mock: records the request line and answers from a queue. */
function stubFetch(console_, responses) {
  const previous = globalThis.fetch
  const calls = []
  let index = 0
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method ?? 'GET' })
    const next = responses[index++]
    if (next === undefined) throw new Error('Unexpected fixture fetch: queue exhausted')
    return next
  }
  return { calls, restore: () => { globalThis.fetch = previous } }
}

test('listConversations falls back to the API name field', { concurrency: false }, async () => {
  const console_ = makeConsole()
  const stub = stubFetch(console_, [json({ code: 0, msg: 'OK', data: { conversations: [
    { id: 'a', name: '(自定义) 共享网盘', status: 'completed', updatedAt: 'x' },
    { id: 'b', title: 'legacy title', name: 'ignored', status: 'working' },
    { id: 'c', status: 'completed' },
  ] } })])
  try {
    const list = await console_.listConversations({ size: 10 })
    assert.deepEqual(list.map(item => item.title), ['(自定义) 共享网盘', 'legacy title', '(未命名)'])
    assert.equal(list[0].id, 'a')
    assert.match(stub.calls[0].url, /\/console\/as\/conversations\/\?type=cloud/)
  } finally {
    stub.restore()
  }
})

test('conversation reads one summary and keeps the name field', { concurrency: false }, async () => {
  const console_ = makeConsole()
  const stub = stubFetch(console_, [json({ code: 0, msg: 'OK', data: {
    id: '2129898583708147712', name: '(自定义) 共享网盘', isUserDefinedTitle: 1,
    status: 'completed', sessionStatus: 'completed', conversationOrigin: 'agents',
    visibility: 'PRIVATE', createdAt: '2026-12-07T19:19:30+08:00', updatedAt: '2026-12-14T14:55:16+08:00',
  } })])
  try {
    const meta = await console_.conversation('2129898583708147712')
    assert.equal(meta.title, '(自定义) 共享网盘')
    assert.equal(meta.userDefined, true)
    assert.equal(meta.status, 'completed')
    assert.equal(meta.origin, 'agents')
    assert.equal(meta.visibility, 'PRIVATE')
    assert.deepEqual(stub.calls, [{ url: 'https://fixture.workbuddy.invalid/console/as/conversations/2129898583708147712', method: 'GET' }])
  } finally {
    stub.restore()
  }
})

test('conversation reports a missing conversation as null, not as a failure', { concurrency: false }, async () => {
  const console_ = makeConsole()
  const stub = stubFetch(console_, [json({ code: 0, msg: 'gone' }, 404)])
  try {
    assert.equal(await console_.conversation('nope'), null)
  } finally {
    stub.restore()
  }
})

test('conversation still rejects an expired login', { concurrency: false }, async () => {
  const console_ = makeConsole()
  const stub = stubFetch(console_, [json({ code: 401, msg: 'unauthorized' }, 401)])
  try {
    await assert.rejects(() => console_.conversation('x'), error => error instanceof WorkBuddyError && error.reason === 'unauthorized')
  } finally {
    stub.restore()
  }
})

test('conversation needs an id', async () => {
  const console_ = makeConsole()
  await assert.rejects(() => console_.conversation(''), /缺少会话 id/)
})
