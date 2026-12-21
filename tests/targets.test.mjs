// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseTarget, parseTargets } from '../lib/targets.js'

test('parseTargets: no explicit target falls back to the caller', () => {
  assert.deepEqual(parseTargets({}), [])
  assert.deepEqual(parseTargets({ target: '' }), [])
  assert.deepEqual(parseTargets({ targets: [] }), [])
})

test('parseTargets: one target or a deduplicated list', () => {
  assert.deepEqual(parseTargets({ target: ' 2000000000000000001 ' }), ['2000000000000000001'])
  assert.deepEqual(parseTargets({ targets: ['a', 'b', 'a'] }), ['a', 'b'])
})

test('parseTargets: target and targets are mutually exclusive', () => {
  assert.throws(() => parseTargets({ target: 'a', targets: ['b'] }), /只能给一个/)
})

test('parseTargets: an empty id in targets is rejected', () => {
  assert.throws(() => parseTargets({ targets: ['a', ' '] }), /空 id/)
})

test('parseTarget: returns one id and rejects fan-out', () => {
  assert.equal(parseTarget({}), '')
  assert.equal(parseTarget({ target: ' a ' }), 'a')
  assert.throws(() => parseTarget({ targets: ['a'] }), /只支持一个 target/)
})
