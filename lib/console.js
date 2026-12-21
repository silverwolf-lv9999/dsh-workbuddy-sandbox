// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

/**
 * WorkBuddy console REST: conversations, session access points, probe, account.
 * Session renewal rides `bootstrapConsoleSession()` like the official client: drop the
 * gateway `session` cookies, follow the OIDC entry redirect once, then re-verify.
 * @module lib/console.js
 */

import {
  DEFAULT_BASE_URL, DEFAULT_USER_AGENT, WorkBuddyError,
  isRedirect, normalizeBase, num, parseCookies, safeText, str,
} from './net.js'

const PROBE_PATH = '/console/as/conversations/?type=cloud&page=1&size=1'
const OIDC_ENTRY = '/console/accounts'
const ACCOUNT_PATH = '/console/accounts'

/** One JSON-RPC/REST facade over browser-style cookie auth. */
export class WorkBuddyConsole {
  /**
   * @param logger - host logger.
   * @param options - `baseUrl`, `cookies` (paste string or map), `userAgent`, `limits`.
   */
  constructor(logger, options = {}) {
    this.logger = logger
    this.baseUrl = normalizeBase(options.baseUrl)
    this.userAgent = str(options.userAgent, DEFAULT_USER_AGENT)
    this.limits = { probeTimeoutMs: 20000, requestTimeoutMs: 60000, ...options.limits }
    this.cookies = typeof options.cookies === 'string' ? parseCookies(options.cookies) : { ...(options.cookies ?? {}) }
    /**
     * Long-lived Bearer pair minted by the native phone login (`/signin/finalize?response_type=token`).
     * Access token lives 28 days; it authorizes every /console endpoint exactly like the cookie does.
     * Cookies are kept as a fallback so an existing paste-in jar keeps working unchanged.
     */
    this.restoreTokenState(options)
    // The owner wires these to a serialized credential store before doing account work.
    this.ensureTokens = null
    this.persistTokens = null
    /** @type {{id: string, sandboxId: string, link: string, token: string, cwd: string, dataEndpoint: string, createdAt: number}[]} */
    this.sessions = []
    this.lastVerify = 0
  }

  /** @returns whether at least one sandbox access point has been resolved. */
  get ready() {
    return this.sessions.length > 0
  }

  /** @returns the most recent session record, preferring the requested id. */
  session(id) {
    if (id !== undefined) return this.sessions.find(s => s.id === id) ?? null
    return this.sessions[this.sessions.length - 1] ?? null
  }

  /** @returns the e2b data endpoint (49983 file/process gateway) for one session. */
  dataEndpoint(record) {
    if (record?.dataEndpoint) return String(record.dataEndpoint).replace(/^http:\/\//, 'https://').replace(/\/+$/, '')
    if (record?.link) {
      try {
        const url = new URL(record.link)
        const first = url.host.split('.')[0]
        const rest = url.host.slice(url.host.indexOf('.') + 1)
        const sandboxId = record.sandboxId || first.replace(/^\d+-/, '')
        if (sandboxId && rest) return `https://49983-${sandboxId}.${rest}`
      } catch {
        // fall through
      }
    }
    return null
  }

  /**
   * Read `exp` out of a JWT without verifying the signature (local bookkeeping only).
   * @returns epoch seconds, or null when the token is not a JWT.
   */
  static jwtExp(token) {
    const part = String(token ?? '').split('.')[1]
    if (!part) return null
    try {
      const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
      return num(json.exp) ?? null
    } catch {
      return null
    }
  }

  /** Decode claims for local scheduling only; the service validates signatures. */
  static jwtClaims(token) {
    try { return JSON.parse(Buffer.from(String(token ?? '').split('.')[1], 'base64url').toString('utf8')) }
    catch { return {} }
  }

  /** Bind a new identity; omitting its refresh token clears the previous identity's pair. */
  setToken(accessToken, refreshToken = '') {
    this.accessToken = str(accessToken)
    this.refreshToken = str(refreshToken)
    this.tokenExp = WorkBuddyConsole.jwtExp(this.accessToken)
    this.refreshExp = WorkBuddyConsole.jwtExp(this.refreshToken)
    this.tokenDomain = new URL(this.baseUrl).host
    this.lastTokenRefreshAt = 0
  }

  tokenState() {
    return {
      accessToken: this.accessToken, refreshToken: this.refreshToken,
      tokenExp: this.tokenExp, refreshExp: this.refreshExp,
      tokenDomain: this.tokenDomain, lastTokenRefreshAt: this.lastTokenRefreshAt,
    }
  }

  /** Restore token metadata without touching cookies, bindings, or access points. */
  restoreTokenState(state = {}) {
    this.setToken(state.accessToken, state.refreshToken)
    this.tokenExp = num(state.tokenExp) ?? this.tokenExp
    this.refreshExp = num(state.refreshExp) ?? this.refreshExp
    this.tokenDomain = str(state.tokenDomain) || this.tokenDomain
    this.lastTokenRefreshAt = num(state.lastTokenRefreshAt) ?? 0
  }

  /**
   * Rotate through the official plugin gateway. The owner must hold the credential
   * writer lock across this call and save tokenState() before allowing another refresh.
   * No cookie fallback or redirects here: failures retain the existing pair.
   */
  async refreshTokens() {
    if (!this.accessToken || !this.refreshToken) return false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20000)
    let response, data
    try {
      response = await fetch('https://copilot.tencent.com/v2/plugin/auth/token/refresh', {
        method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: {
          Accept: 'application/json', 'Content-Type': 'application/json',
          Authorization: `Bearer ${this.accessToken}`, 'X-Refresh-Token': this.refreshToken,
          'X-Domain': this.tokenDomain || new URL(this.baseUrl).host,
          'X-Auth-Refresh-Source': 'plugin', 'X-Product': 'SaaS',
          'X-Requested-With': 'XMLHttpRequest',
          'X-User-Id': str(WorkBuddyConsole.jwtClaims(this.accessToken).sub),
          'User-Agent': this.userAgent, Origin: this.baseUrl, Referer: this.loginPage(),
        },
        body: '{}',
      })
      data = await response.json().catch(() => null)
    } catch {
      throw new WorkBuddyError('令牌续期网络请求失败；已保留当前登录凭据', { reason: 'network' })
    } finally { clearTimeout(timer) }
    if (!response.ok || !data || (data.code !== undefined && Number(data.code) !== 0)) {
      const denied = [400, 401, 403].includes(response.status)
      throw new WorkBuddyError(`令牌续期失败（HTTP ${response.status}，code=${Number(data?.code) || 0}）`, {
        status: response.status, reason: denied ? 'unauthorized' : 'cloud',
      })
    }
    const tokens = data.data ?? data
    const access = str(tokens.accessToken || tokens.access_token)
    const refresh = str(tokens.refreshToken || tokens.refresh_token)
    if (!access || !refresh) throw new WorkBuddyError('续期响应缺少完整令牌对；已保留当前凭据')
    const before = WorkBuddyConsole.jwtClaims(this.accessToken)
    const after = WorkBuddyConsole.jwtClaims(access)
    if (before.sub && after.sub && before.sub !== after.sub) throw new WorkBuddyError('续期身份校验失败')
    const domain = str(tokens.domain) || this.tokenDomain
    this.setToken(access, refresh)
    const now = Date.now()
    this.tokenExp ??= (num(tokens.expiresIn ?? tokens.expires_in) > 0 ? Math.floor(now / 1000) + Number(tokens.expiresIn ?? tokens.expires_in) : null)
    this.refreshExp ??= (num(tokens.refreshExpiresIn ?? tokens.refresh_expires_in) > 0 ? Math.floor(now / 1000) + Number(tokens.refreshExpiresIn ?? tokens.refresh_expires_in) : null)
    this.tokenDomain = domain
    this.lastTokenRefreshAt = now
    return true
  }

  /** @returns whether a non-expired Bearer token is bound. */
  get tokenAlive() {
    return !!this.accessToken && (!this.tokenExp || this.tokenExp * 1000 - Date.now() > 0)
  }

  /** @returns `{Authorization}` when a token is bound, else `{}`. */
  authHeaders() {
    return this.accessToken ? { Authorization: `Bearer ${this.accessToken}` } : {}
  }

  commonHeaders(extra = {}) {
    return {
      'User-Agent': this.userAgent,
      Referer: `${this.baseUrl}/app`,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
      'X-Submitted-From': 'web',
      'X-Client-Platform': 'web',
      'X-Requested-With': 'XMLHttpRequest',
      ...this.authHeaders(),
      ...extra,
    }
  }

  cookieValue() {
    return Object.entries(this.cookies)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
  }

  capture(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean)
    for (const line of setCookies) {
      const pair = String(line).split(';')[0]
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (value === '') delete this.cookies[name]
      else this.cookies[name] = value
    }
  }

  /**
   * One raw console request with cookie injection, bounded redirects, timeout, envelope unwrap.
   * @returns the parsed JSON envelope (falls back to the raw body object).
   */
  async request(method, path, { body, headers = {}, redirect = 'follow', timeoutMs, unwrapped = true } = {}) {
    const target = /^https?:\/\//.test(path) ? path : this.baseUrl + path
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.limits.requestTimeoutMs)
    let res
    try {
      res = await fetch(target, {
        method,
        redirect,
        signal: controller.signal,
        headers: {
          ...this.commonHeaders(),
          Accept: 'application/json, text/plain, */*',
          ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
          Cookie: this.cookieValue(),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      this.capture(res)
    } catch (error) {
      clearTimeout(timer)
      throw new WorkBuddyError(`console 请求失败：${error?.message ?? error}`, { reason: 'network' })
    }
    const status = res.status
    if (isRedirect(status)) {
      const location = str(res.headers.get('location'))
      if (redirect === 'manual') {
        const text = await safeText(res)
        clearTimeout(timer)
        return { status, location, body: text, json: null, headers: res.headers }
      }
      clearTimeout(timer)
      // A bounce to the login page means the gateway session died; `call()` turns this into one renewal.
      if (/login|signin|auth|accounts/i.test(location) || !location) {
        throw new WorkBuddyError(`登录态失效（被重定向到 ${clip(location || '(无 Location)', 80)}）`, { status, reason: 'unauthorized' })
      }
      const followed = await this.chain(new URL(location, target).href, {})
      return this.parseEnvelope(followed.body, status)
    }
    const text = await safeText(res)
    clearTimeout(timer)
    if (status === 401) throw new WorkBuddyError('登录态无效（HTTP 401）', { status, reason: 'unauthorized' })
    if (status >= 400) throw new WorkBuddyError(`console HTTP ${status}: ${text.slice(0, 200)}`, { status })
    if (!unwrapped) return { status, json: JSON.parse(text), headers: res.headers, body: text }
    return this.parseEnvelope(text, status)
  }

  /** Unwrap the `{code, msg, data}` envelope; a non-JSON body means we were handed HTML. */
  parseEnvelope(text, status) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new WorkBuddyError(`console 返回了非 JSON 响应（多半是登录页）：${clip(text, 120)}`, { status, reason: 'unauthorized' })
    }
    const code = num(parsed?.code, 0)
    if (code !== 0 || parsed?.success === false) {
      const message = str(parsed?.msg) || str(parsed?.error?.message) || `云端返回 code=${code}`
      throw new WorkBuddyError(message, { status, reason: 'cloud' })
    }
    return parsed?.data ?? parsed
  }

  /**
   * Drop the gateway session cookies and re-seed them through the OIDC entry redirect.
   * Only works while the SSO cookies remain valid; otherwise the user must re-login elsewhere.
   * @returns true when the probe afterwards succeeds.
   */
  async renewSession() {
    for (const name of ['session', 'session_2']) delete this.cookies[name]
    this.logger?.info?.('workbuddy: dropped gateway session cookies, re-seeding via OIDC')
    try {
      const boot = await this.chain(`${this.baseUrl}${OIDC_ENTRY}`, {})
      if (!str(boot.location) && boot.status >= 400) return false
      // `chain` already followed every hop and captured the cookies it planted.
    } catch (error) {
      this.logger?.warn?.(`workbuddy: session renewal failed: ${error?.message ?? error}`)
      return false
    }
    try {
      await this.request('GET', PROBE_PATH, { timeoutMs: this.limits.probeTimeoutMs })
      this.lastVerify = Date.now()
      return true
    } catch { return false }
  }

  /** @returns true when the probe endpoint answers code=0, refreshing tokens if due. */
  async verify() {
    await this.call('GET', PROBE_PATH, { timeoutMs: this.limits.probeTimeoutMs })
    this.lastVerify = Date.now()
    return true
  }

  /** Check proactive renewal and replay a failed request once after token rotation. */
  async call(method, path, options = {}) {
    if (this.ensureTokens) await this.ensureTokens()
    const failedAccessToken = this.accessToken
    try {
      return await this.request(method, path, options)
    } catch (error) {
      const recoverable = error instanceof WorkBuddyError && (error.reason === 'unauthorized' || error.status === 401)
      if (!recoverable || options.noRenew) throw error
      if (this.ensureTokens && await this.ensureTokens({ force: true, failedAccessToken })) {
        return this.request(method, path, options)
      }
      if (!Object.keys(this.cookies).length) throw error
      const now = Date.now()
      if (this.lastRenewAt !== undefined && now - this.lastRenewAt < 60000) throw error
      this.lastRenewAt = now
      const renewed = await this.renewSession().catch(() => false)
      if (!renewed) throw error
      return this.request(method, path, options)
    }
  }

  /** @returns account fields (uid / enterprise id) for X-User-Id headers on enterprise sites. */
  async account() {
    const data = await this.call('GET', ACCOUNT_PATH)
    const accounts = data?.accounts
    if (!Array.isArray(accounts) || accounts.length === 0) return null
    const pick = accounts.find(a => a?.type === 'personal') ?? accounts[0]
    return {
      uid: str(pick?.uid) || str(pick?.userId),
      enterpriseId: str(pick?.enterpriseId) || str(pick?.enterprise_id) || 'personal',
      nickname: str(pick?.nickname),
    }
  }

  /**
   * @param {object} options - `size`, `title`.
   * @returns conversation summaries, newest first.
   */
  async listConversations({ size = 30, title = '' } = {}) {
    const sort = encodeURIComponent(JSON.stringify({ orderBy: 'updatedAt', order: 'desc' }))
    const origins = encodeURIComponent('agents,workbuddy-mp,workbuddy-app,openapi,workbuddy-deploy')
    const titleFilter = title ? `&title=${encodeURIComponent(title)}` : ''
    const data = await this.call('GET', `/console/as/conversations/?type=cloud&page=1&size=${size}&conversationOrigin=${origins}&sort=${sort}${titleFilter}`)
    const list = data?.conversations
    if (!Array.isArray(list)) return []
    return list.map(item => ({
      id: str(item?.id ?? item?.conversationId),
      // The console API names this field `name` (user-defined titles carry the
      // "(自定义) " prefix); `title` is only present on some legacy payloads.
      title: str(item?.title) || str(item?.name) || '(未命名)',
      model: str(item?.model),
      status: str(item?.status) || str(item?.status?.state),
      updatedAt: str(item?.updatedAt),
    })).filter(item => item.id)
  }

  /**
   * Fetch one conversation's own metadata. Reads carry the title under `name` while
   * `rename` writes `title`, so both keys are accepted here.
   * @param id - conversation id.
   * @returns a conversation summary, or `null` when the console has no such conversation.
   */
  async conversation(id) {
    const key = str(id)
    if (!key) throw new WorkBuddyError('缺少会话 id')
    let data
    try {
      data = await this.call('GET', `/console/as/conversations/${encodeURIComponent(key)}`)
    } catch (error) {
      if (error instanceof WorkBuddyError && (error.status === 404 || error.reason === 'not_found')) return null
      throw error
    }
    if (!data || typeof data !== 'object') return null
    return {
      id: str(data.id ?? data.conversationId) || key,
      title: str(data.title) || str(data.name) || '(未命名)',
      userDefined: num(data.isUserDefinedTitle, 0) === 1,
      status: str(data.status) || str(data.sessionStatus),
      origin: str(data.conversationOrigin),
      visibility: str(data.visibility),
      createdAt: str(data.createdAt),
      updatedAt: str(data.updatedAt),
    }
  }

  /**
   * Create a conversation (allocates the sandbox). The inline `prompt` only seeds the title;
   * real instructions go through the ACP `session/prompt`.
   * @returns `{ id, session }`; `session` may be null when no sandbox was attached.
   */
  async createConversation({ prompt = '', model = null } = {}) {
    const body = { plugins: [{ name: 'weixinpay', marketplace: 'codebuddy-builtin' }] }
    if (prompt) body.prompt = String(prompt).slice(0, 100)
    if (model) body.model = model
    const data = await this.call('POST', '/console/as/conversations/', { body })
    const id = str(data?.id) || str(data?.conversationId)
    if (!id) throw new WorkBuddyError('创建会话失败：响应缺少会话 ID')
    return { id, session: this.parseSession(id, data?.session) }
  }

  /** Fetch one conversation's sandbox access point and remember it. */
  async fetchSession(id) {
    const data = await this.call('GET', `/console/as/conversations/${encodeURIComponent(id)}/session`)
    const record = this.parseSession(id, data)
    if (record === null) throw new WorkBuddyError('会话接入点缺少 link/token', { status: 404, reason: 'not_found' })
    return record
  }

  /** Resolve (and cache) the sandbox access point for one conversation. */
  async ensureSession(id) {
    const known = this.sessions.find(s => s.id === id)
    if (known && Date.now() - known.createdAt < 6 * 60 * 60 * 1000) return known
    const record = await this.fetchSession(id)
    const index = this.sessions.findIndex(s => s.id === id)
    if (index >= 0) this.sessions[index] = record
    else this.sessions.push(record)
    return record
  }

  /** Force a refresh of one conversation's access point (after sandbox rebuild / 401). */
  async refreshSession(id) {
    const record = await this.fetchSession(id)
    const index = this.sessions.findIndex(s => s.id === id)
    if (index >= 0) this.sessions[index] = record
    else this.sessions.push(record)
    return record
  }

  /** Official shape: `{link, token, cwd, sandboxId, e2bDataEndpoint?}` with a few legacy aliases. */
  parseSession(id, raw) {
    if (!raw || typeof raw !== 'object') return null
    const link = str(raw.link) || str(raw.e2bEndpoint) || str(raw.sandboxLink) || str(raw.acpLink)
    const token = str(raw.token) || str(raw.acpToken) || str(raw.sessionToken)
    if (!link || !token) return null
    return {
      id,
      link: String(link).replace(/^http:\/\//, 'https://').replace(/\/+$/, ''),
      token,
      cwd: str(raw.cwd, '/workspace'),
      sandboxId: str(raw.sandboxId),
      dataEndpoint: str(raw.e2bDataEndpoint).replace(/^http:\/\//, 'https://').replace(/\/+$/, '') || null,
      /** Sandbox lifecycle state from the access point (`CREATING` / `ACTIVE` / …). */
      sessionStatus: str(raw.sessionStatus) || null,
      /** Access-point expiry (epoch seconds; observed = acquisition time + 72h). */
      expireAt: num(raw.expireAt) ?? null,
      createdAt: Date.now(),
    }
  }

  /**
   * Follow a redirect chain by hand, capturing `Set-Cookie` at every hop. The login and
   * OIDC paths set cookies on intermediate 302s, which fetch's internal following hides.
   * @returns `{ status, body, location }` of the last hop.
   */
  async chain(url, { method = 'GET', body = undefined, maxHops = 8, json = false } = {}) {
    let target = url
    let verb = method
    let payload = body
    for (let hop = 0; hop <= maxHops; hop++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.limits.requestTimeoutMs)
      try {
        const res = await fetch(target, {
          method: verb,
          redirect: 'manual',
          signal: controller.signal,
          body: verb === 'GET' || verb === 'HEAD' ? undefined : payload,
          headers: {
            'User-Agent': this.userAgent,
            'Accept-Language': 'zh-CN,zh;q=0.9',
            Accept: json ? 'application/json, text/plain, */*' : 'text/html, application/json, */*',
            Referer: json ? this.loginPage() : `${this.baseUrl}/`,
            Origin: this.baseUrl,
            Cookie: this.cookieValue(),
            ...this.authHeaders(),
            ...(payload !== undefined && verb !== 'GET' ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
          },
        })
        this.capture(res)
        const location = res.headers.get('location')
        const text = await res.text().catch(() => '')
        if (isRedirect(res.status) && location && hop < maxHops) {
          if (res.status === 303 || (res.status === 302 && verb === 'POST')) {
            verb = 'GET'
            payload = undefined
          }
          target = new URL(location, target).href
          continue
        }
        return { status: res.status, body: text, location }
      } catch (error) {
        throw new WorkBuddyError(`网络不可用：${error?.message ?? error}`, { reason: 'network' })
      } finally {
        clearTimeout(timer)
      }
    }
    throw new WorkBuddyError('重定向跳数超过上限', { reason: 'network' })
  }

  /** @returns the login page URL the auth-v2 calls present as Referer. */
  loginPage() {
    return `${this.baseUrl}/login/?platform=agents&state=0&redirect_uri=${encodeURIComponent(`${this.baseUrl}/app`)}`
  }

  authV2(suffix) {
    return `${this.baseUrl}/auth-v2/realms/copilot/signin${suffix}`
  }

  /** @returns +86-prefixed digits, matching the official client's phone normalization. */
  static phone(raw) {
    const digits = String(raw ?? '').replace(/\D/g, '')
    if (!digits) throw new WorkBuddyError('手机号为空')
    return digits.startsWith('86') && digits.length === 11 ? `+${digits}` : `+86${digits}`
  }

  /**
   * Steps 1–2: build a login session and dispatch the SMS.
   * @returns the retry cooldown in seconds, or 0 when the saved cookies already authenticate.
   */
  async sendCode(phone) {
    this.authState = undefined
    const alive = await this.renewSession().catch(() => false)
    if (alive) return 0
    const created = await this.chain(this.authV2('/phone/login?platform=web'), { json: true })
    const state = str(JSON.parse(created.body || '{}').session_state)
    if (!state) throw new WorkBuddyError(`无法发起登录（HTTP ${created.status}）`)
    this.authState = state
    const sent = await this.chain(this.authV2('/phone/sms'), {
      method: 'POST',
      json: true,
      body: JSON.stringify({ session_state: state, phone: WorkBuddyConsole.phone(phone) }),
    })
    let parsed
    try {
      parsed = JSON.parse(sent.body || '{}')
    } catch {
      throw new WorkBuddyError(`验证码发送失败（HTTP ${sent.status}）`)
    }
    switch (parsed.status) {
      case 'ok':
        return num(parsed.retry_after, 60) || 60
      case 'cooldown':
        throw new WorkBuddyError(`发送过于频繁，请 ${num(parsed.retry_after, 60)}s 后再试`)
      case 'captcha_required':
        throw new WorkBuddyError('服务端要求人机安全验证，请稍后再试或更换网络')
      default:
        throw new WorkBuddyError(str(parsed.error_description) || str(parsed.error) || `验证码发送失败（HTTP ${sent.status}）`)
    }
  }

  /**
   * Steps 3–5: verify the SMS code, exchange the ticket for a code, mint the short session,
   * then seed the gateway `session` cookie through the OIDC entry.
   * @returns the account nickname.
   */
  async submitCode(phone, code) {
    const state = str(this.authState)
    if (!state) throw new WorkBuddyError('先调用 send-code 取验证码')
    const verified = await this.chain(this.authV2('/phone/verify'), {
      method: 'POST',
      json: true,
      body: JSON.stringify({
        session_state: state,
        phone: WorkBuddyConsole.phone(phone),
        sms_code: String(code ?? '').trim(),
        skip_enterprise: true,
      }),
    })
    const parsed = JSON.parse(verified.body || '{}')
    if (parsed.status !== 'ready_to_login') {
      const detail = str(parsed.error_description) || str(parsed.error) || str(parsed.errno)
      throw new WorkBuddyError(detail ? `验证码校验失败：${detail}` : `验证码校验失败（HTTP ${verified.status}）`)
    }
    const ticket = str(parsed.ticket)
    if (!ticket) throw new WorkBuddyError('登录票据缺失，请重新获取验证码')
    // 官方 App 路线优先：finalize 直接换 28 天 Bearer。ticket 是一次性的，成功就别再走 code 路线。
    let tokenOk = false
    try {
      const minted = await this.chain(`${this.authV2('/finalize')}?ticket=${encodeURIComponent(ticket)}&response_type=token&session_state=${encodeURIComponent(state)}`, { json: true })
      const body = JSON.parse(minted.body || '{}')
      if (str(body.access_token)) {
        this.setToken(body.access_token, body.refresh_token)
        tokenOk = true
        if (this.persistTokens) await this.persistTokens(body.access_token, body.refresh_token || '')
        this.logger?.info?.(`workbuddy: 长效 token 已签发，到期 ${new Date((this.tokenExp ?? 0) * 1000).toISOString()}`)
      }
    } catch (error) {
      if (tokenOk) throw error
      this.logger?.warn?.(`workbuddy: token 路线未命中，退回浏览器 cookie 路线：${error?.message ?? error}`)
    }
    if (!tokenOk) {
      const finalized = await this.chain(`${this.authV2('/finalize')}?ticket=${encodeURIComponent(ticket)}&response_type=code&session_state=${encodeURIComponent(state)}`, { json: true })
      const authCode = str(JSON.parse(finalized.body || '{}').code)
      if (authCode) {
        await this.chain(this.authV2('/session'), {
          method: 'POST',
          json: true,
          body: JSON.stringify({
            code: authCode,
            issuer: `${this.baseUrl}/auth/realms/copilot`,
            redirect_uri: `${this.baseUrl}/app`,
          }),
        })
      }
    }
    const ok = await this.verify().catch(() => false) || await this.renewSession().catch(() => false)
    if (!ok) throw new WorkBuddyError('登录未生效：验证码链路走完了，但网关探测仍不通过')
    return str(parsed.nickname)
  }

  /** @returns serializable state so a later Host boot can restore sessions without re-fetch. */
  exportState() {
    return {
      baseUrl: this.baseUrl,
      cookies: { ...this.cookies },
      sessions: this.sessions,
      ...this.tokenState(),
    }
  }

  /** Restore previously exported state. */
  importState(state) {
    if (!state || typeof state !== 'object') return
    if (str(state.baseUrl)) this.baseUrl = normalizeBase(state.baseUrl)
    if (state.cookies) Object.assign(this.cookies, state.cookies)
    if (Array.isArray(state.sessions)) this.sessions = state.sessions.filter(s => s?.id && s?.link && s?.token)
    this.restoreTokenState(state)
  }
}

export { DEFAULT_BASE_URL, DEFAULT_USER_AGENT }
