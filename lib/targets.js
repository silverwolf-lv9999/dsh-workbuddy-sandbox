// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

import { WorkBuddyError } from './net.js'

/**
 * Read explicit sandbox targets from tool arguments.
 *
 * `target` is one conversation id; `targets` is an array for fan-out. Giving both is
 * ambiguous and rejected. An empty result means the caller should fall back to the
 * sandbox bound to the current DSH session.
 *
 * @returns normalized, deduplicated conversation ids.
 */
export function parseTargets(args = {}) {
  const single = typeof args.target === 'string' ? args.target.trim() : ''
  const many = Array.isArray(args.targets) ? args.targets.map(value => String(value ?? '').trim()) : []
  if (single && many.length > 0) throw new WorkBuddyError('target 和 targets 只能给一个')
  const ids = many.length > 0 ? many : single ? [single] : []
  if (ids.some(id => id === '')) throw new WorkBuddyError('targets 里不能有空 id')
  return [...new Set(ids)]
}

/** @returns the single explicit target id, or '' when none was given. */
export function parseTarget(args = {}) {
  if (Array.isArray(args.targets) && args.targets.length > 0) {
    throw new WorkBuddyError('这个工具一次只支持一个 target，不支持 targets')
  }
  return parseTargets(args)[0] ?? ''
}
