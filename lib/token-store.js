// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

import { Buffer } from 'node:buffer'

const DAY = 24 * 60 * 60 * 1000
const ROTATE_AFTER = 7 * DAY
const ACCESS_WINDOW = 3 * DAY
const REFRESH_WINDOW = 7 * DAY
const RETRY_AFTER = 60 * 1000

const text = value => typeof value === 'string' ? value : ''
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
const payloadOf = record => record?.kind === 'grant' && record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
  ? record.payload
  : null

/** Copy only token fields. Cookies, sessions and other plugin state belong to the caller. */
function tokenState(payload) {
  return {
    accessToken: text(payload?.accessToken),
    refreshToken: text(payload?.refreshToken),
    tokenExp: positive(payload?.tokenExp),
    refreshExp: positive(payload?.refreshExp),
    tokenDomain: text(payload?.tokenDomain),
    lastTokenRefreshAt: positive(payload?.lastTokenRefreshAt) ?? 0,
  }
}

function samePair(left, right) {
  return left.accessToken === right.accessToken && left.refreshToken === right.refreshToken
}

function replaceTokens(current, state) {
  return {
    ...current,
    kind: 'grant',
    payload: { ...payloadOf(current), ...state },
  }
}

function claims(token) {
  try {
    const part = token.split('.')[1]
    if (!part) return {}
    const parsed = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function rotationDue(state, now) {
  const access = claims(state.accessToken)
  const refresh = claims(state.refreshToken)
  const accessExp = positive(state.tokenExp) ?? positive(access.exp)
  const refreshExp = positive(state.refreshExp) ?? positive(refresh.exp)
  if (accessExp && accessExp * 1000 - now <= ACCESS_WINDOW) return true
  if (refreshExp && refreshExp * 1000 - now <= REFRESH_WINDOW) return true
  // lastTokenRefreshAt is milliseconds; JWT iat is seconds. Old records may lack the former.
  const issuedAt = positive(access.iat) ?? positive(refresh.iat)
  const refreshedAt = positive(state.lastTokenRefreshAt) ?? (issuedAt ? issuedAt * 1000 : null)
  return refreshedAt === null || now - refreshedAt >= ROTATE_AFTER
}

function errorOf(error) {
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Coordinate token state with the Host credential record.
 *
 * The caller owns console/index integration. The credentials service must keep the complete
 * async modifyRecord callback exclusive across processes, including refreshTokens' network I/O.
 * sync/ensure return a boolean; bind rejects if its explicit replacement was not saved.
 */
export class TokenStore {
  constructor(console_, credentials, recordKey) {
    this.console = console_
    this.credentials = credentials
    this.recordKey = recordKey
    this.lastError = null
    this._tail = Promise.resolve()
    this._flight = null
    this._epoch = 0
    this._retryAt = 0
    // A successful remote rotation can outlive a failed disk write. Never replay its old RT.
    this._pending = null
  }

  _enqueue(operation) {
    const result = this._tail.then(operation)
    this._tail = result.then(() => undefined, () => undefined)
    return result
  }

  _state() {
    return tokenState(this.console.tokenState())
  }

  _restore(state) {
    this.console.restoreTokenState(tokenState(state))
  }

  _adopt(state) {
    const changed = !samePair(this._state(), state)
    this._restore(state)
    if (changed) {
      this.lastError = null
      this._retryAt = 0
    }
  }

  _saved() {
    this.lastError = null
    this._retryAt = 0
  }

  _failed(error) {
    this.lastError = errorOf(error)
    this._retryAt = Date.now() + RETRY_AFTER
    return false
  }

  /** Hydrate only the six token fields, including an explicit clear or deleted record. */
  sync() {
    return this._enqueue(async () => {
      try {
        const state = tokenState(payloadOf(await this.credentials.readRecord(this.recordKey)))
        if (this._pending && state.accessToken && samePair(state, this._pending.base)) {
          // Disk still holds the spent pair. Keep the newly rotated in-memory pair until flush.
          this._restore(this._pending.state)
        } else {
          const hadPending = !!this._pending
          this._pending = null
          this._adopt(state)
          if (hadPending) this._saved()
        }
        return !!this.console.tokenAlive
      } catch (error) {
        return this._failed(error)
      }
    })
  }

  /** Atomically replace the pair; omitting refresh intentionally clears the previous RT. */
  bind(access, refresh = '') {
    const accessToken = text(access).trim()
    const refreshToken = text(refresh).trim()
    // A bind is a queue barrier: an ensure requested after it must not join an older flight.
    this._epoch++
    return this._enqueue(async () => {
      const before = this._state()
      let replacement
      try {
        await this.credentials.modifyRecord(this.recordKey, async current => {
          if (current && current.kind !== 'grant') throw new Error('Token record is not a grant')
          // Derive metadata via the console contract without inheriting the prior account's fields.
          try {
            this._restore({})
            this.console.setToken(accessToken, refreshToken)
            replacement = { ...this._state(), lastTokenRefreshAt: 0 }
          } finally {
            this._restore(before)
          }
          if (!current && !accessToken) return undefined
          return replaceTokens(current, replacement)
        })
        this._restore(replacement ?? {})
        this._pending = null
        this._saved()
        return !!this.console.tokenAlive
      } catch (error) {
        this._restore(before)
        this._failed(error)
        throw this.lastError
      }
    })
  }

  /**
   * Read, decide, rotate and replace under the same record lock. A failedAccessToken identifies
   * a 401 recovery: adopt another writer's new AT instead of rotating its fresh pair again.
   */
  ensure({ force = false, failedAccessToken } = {}) {
    const hasFailedAccess = typeof failedAccessToken === 'string' && failedAccessToken.length > 0
    const recovery = !!force || hasFailedAccess
    const active = this._flight?.epoch === this._epoch ? this._flight : null
    if (active && (!recovery || active.recovery)) return active.promise
    // A recovery is stronger than an ordinary no-op check: queue it after that flight,
    // rather than mutating its options after the locked decision may already have run.
    // Capture the original AT now so an earlier successful rotation is adopted, not repeated.
    const failed = hasFailedAccess ? failedAccessToken : (force ? text(this.console.accessToken) : undefined)
    const flight = {
      epoch: this._epoch,
      recovery,
      promise: this._enqueue(() => this._ensure({ force, failedAccessToken: failed })),
    }
    this._flight = flight
    const clear = () => {
      if (this._flight === flight) this._flight = null
    }
    flight.promise.then(clear, clear)
    return flight.promise
  }

  async _ensure({ force, failedAccessToken }) {
    let outcome = false
    let pendingWrite = null
    try {
      await this.credentials.modifyRecord(this.recordKey, async current => {
        const stored = tokenState(payloadOf(current))
        if (this._pending) {
          const pending = this._pending
          if (!stored.accessToken || !samePair(stored, pending.base)) {
            // A delete, clear, switch, or another successful rotation wins over our pending write.
            this._pending = null
            this._adopt(stored)
            this._saved()
            outcome = !!this.console.tokenAlive
            return undefined
          }
          // Retrying persistence is safe immediately: it does not spend another refresh token.
          this._restore(pending.state)
          pendingWrite = pending
          outcome = !!this.console.tokenAlive
          return replaceTokens(current, pending.state)
        }

        this._adopt(stored)
        outcome = !!this.console.tokenAlive
        // Passive operations never recreate an absent/cleared binding, even if forced.
        if (!stored.accessToken) return undefined
        const recovering = typeof failedAccessToken === 'string' && failedAccessToken.length > 0
        if (recovering && failedAccessToken !== stored.accessToken) return undefined
        if (!force && !recovering && !rotationDue(stored, Date.now())) return undefined
        if (!stored.refreshToken) {
          if (force || recovering || !outcome) {
            this.lastError = new Error('No refresh token is bound')
            outcome = false
          }
          return undefined
        }
        if (Date.now() < this._retryAt) {
          outcome = false
          return undefined
        }

        const before = this._state()
        try {
          if (!await this.console.refreshTokens()) throw new Error('Token refresh did not succeed')
          const next = this._state()
          if (!next.accessToken) throw new Error('Token refresh returned no access token')
          if (!next.lastTokenRefreshAt) next.lastTokenRefreshAt = Date.now()
          this._restore(next)
          this._pending = { base: stored, state: next }
          pendingWrite = this._pending
          outcome = !!this.console.tokenAlive
          // No await between receiving the rotated pair and returning its durable replacement.
          return replaceTokens(current, next)
        } catch (error) {
          this._restore(before)
          throw error
        }
      })
      if (pendingWrite && this._pending === pendingWrite) this._pending = null
      if (pendingWrite) this._saved()
      return outcome
    } catch (error) {
      // If persistence failed after rotation, _pending and the new console pair remain intact.
      return this._failed(error)
    }
  }
}
