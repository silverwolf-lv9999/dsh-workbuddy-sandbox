// SPDX-License-Identifier: GPL-3.0-only
// SPDX-FileCopyrightText: 2026 silverwolf-lv9999

/**
 * WorkBuddy cloud sandbox as a DSH execution target.
 *
 * What this mounts: model-facing tools (`wb_*`) that run commands and files inside the
 * official WorkBuddy E2B sandbox of one cloud conversation, plus the account / conversation
 * plumbing that reaches it. The DSH session keeps its own local workspace; the sandbox is a
 * second, explicitly addressed execution world.
 *
 * Wire facts follow the CloudBuddy protocol notes: console REST (`/console/as/conversations`),
 * ACP over SSE + JSON-RPC, and the E2B envd gateway (Connect RPC filesystem + `/files` +
 * `process.Process/Start`). Secrets (gateway/SSO cookies, sandbox tokens) live in one
 * credential record, never in the patch file.
 *
 * No `@deepseek-ai/*` runtime imports: the bundle installs with zero dependencies.
 * @module index.js
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { WorkBuddyConsole } from './lib/console.js'
import { TokenStore } from './lib/token-store.js'
import { SandboxGateway } from './lib/sandbox.js'
import { AcpConnection } from './lib/acp.js'
import { parseTarget, parseTargets } from './lib/targets.js'
import {
  DEFAULT_BASE_URL, DEFAULT_USER_AGENT, WorkBuddyError,
  bytes as humanBytes, clip, parseCookies, sandboxPath,
} from './lib/net.js'

export const name = 'workbuddy-cloud'
export const inject = ['tools', 'commands', 'credentials', 'systemPrompt', 'workingDirectory']

/** Credential record holding cookies, resolved access points, and per-session bindings. */
const RECORD = 'dsh-workbuddy-sandbox/session'

const DEFAULTS = {
  roots: ['/workspace'],
  execTimeoutMs: 180000,
  maxOutputChars: 24000,
  maxFileBytes: 4 * 1024 * 1024,
  chatTimeoutMs: 600000,
  // 默认登录后即可见，调用时用 target 指定沙箱；设 true 则退回“先绑定才显示工具”的旧行为。
  requireBinding: false,
  sandboxPrompt: true,
  allowAnyLocalPath: false,
  // >0 时对所有已绑定沙箱自动敲活（每 N 秒一次 envd ListDir）；0 = 关，交给 wb_keepalive on。
  keepaliveSec: 0,
}

/** @returns a `{ text }` output contract so every tool result is one readable block. */
function textOutput() {
  return {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  }
}

/**
 * Build one tool definition with the shared text-output contract and error-to-text containment.
 * @param options - `name`, `description`, `properties`, `required`, `run`, `title`, `kind`, `timeoutMs`.
 */
function tool(options) {
  const definition = {
    name: options.name,
    description: options.description,
    parameters: {
      type: 'object',
      properties: options.properties ?? {},
      required: options.required ?? [],
    },
    output: textOutput(),
    execute: async (args, exec) => {
      try {
        return { text: await options.run(args ?? {}, exec) }
      } catch (error) {
        const detail = error instanceof WorkBuddyError
          ? `${error.message}（reason=${error.reason}${error.status > 0 ? `, http=${error.status}` : ''}）`
          : String(error?.message ?? error)
        return { text: `失败：${clip(detail, 1500)}` }
      }
    },
    presentCall: args => ({ card: 'generic', title: options.title(args ?? {}), kind: options.kind ?? 'other', rawInput: args ?? {} }),
  }
  if (options.timeoutMs !== undefined) definition.timeoutMs = options.timeoutMs
  return definition
}

const STRING = { type: 'string' }
const INTEGER = { type: 'integer' }
const BOOLEAN = { type: 'boolean' }

/** @returns a one-line key/value block. */
function table(rows) {
  const width = Math.max(0, ...rows.map(([key]) => String(key).length))
  return rows.map(([key, value]) => `${String(key).padEnd(width)}  ${value ?? ''}`).join('\n')
}

/**
 * @param ctx - host plugin context.
 * @param config - row configuration (all keys optional, see DEFAULTS).
 */
export async function apply(ctx, config) {
  const settings = { ...DEFAULTS, ...(config ?? {}) }
  const roots = (settings.roots ?? DEFAULTS.roots).map(root => String(root).replace(/\/+$/, '') || '/')

  const console_ = new WorkBuddyConsole(ctx.logger, {
    baseUrl: settings.baseUrl || DEFAULT_BASE_URL,
    userAgent: settings.userAgent || DEFAULT_USER_AGENT,
    cookies: {},
    limits: { requestTimeoutMs: Math.max(30000, settings.execTimeoutMs) },
  })
  const tokenStore = new TokenStore(console_, ctx.credentials, RECORD)
  console_.ensureTokens = options => tokenStore.ensure(options)
  console_.persistTokens = (access, refresh) => tokenStore.bind(access, refresh)
  /** @type {Map<string, string>} DSH session id -> cloud conversation id */
  const bindings = new Map()

  // ---- durable state -------------------------------------------------------------

  async function loadState() {
    const record = await ctx.credentials.readRecord(RECORD)
    const payload = record?.kind === 'grant' ? record.payload : null
    if (!payload || typeof payload !== 'object') {
      await tokenStore.sync()
      return
    }
    Object.assign(console_.cookies, payload.cookies ?? {})
    console_.baseUrl = payload.baseUrl || console_.baseUrl
    console_.userAgent = payload.userAgent || console_.userAgent
    await tokenStore.sync()
    if (Array.isArray(payload.sessions)) {
      console_.sessions = payload.sessions.filter(item => item?.id && item?.link && item?.token)
    }
    if (payload.bindings && typeof payload.bindings === 'object') {
      bindings.clear()
      for (const [session, conversation] of Object.entries(payload.bindings)) bindings.set(session, String(conversation))
    }
    // 恢复上次设定的保活定时器（重启 DSH 后继续敲活，不必重新 on）
    if (payload.keepalive && typeof payload.keepalive === 'object') {
      for (const [conversation, intervalSec] of Object.entries(payload.keepalive)) {
        if ([...bindings.values()].includes(conversation)) startKeepalive(conversation, intervalSec)
      }
    }
    if (Number(settings.keepaliveSec) > 0) {
      for (const conversation of new Set(bindings.values())) if (!keepaliveTimers.has(conversation)) startKeepalive(conversation, settings.keepaliveSec)
    }
  }

  async function saveState({ allowCreate = false } = {}) {
    await ctx.credentials.modifyRecord(RECORD, async current => {
      if (!current && !allowCreate) return undefined
      if (current && current.kind !== 'grant') throw new WorkBuddyError('WorkBuddy 凭据记录类型异常')
      return {
        ...current,
        kind: 'grant',
        payload: {
          ...current?.payload,
          cookies: { ...console_.cookies },
          baseUrl: console_.baseUrl,
          userAgent: console_.userAgent,
          sessions: console_.sessions.slice(-12),
          bindings: Object.fromEntries(bindings),
          keepalive: Object.fromEntries([...keepaliveTimers].map(([conversation, timer]) => [conversation, timer.intervalSec])),
          savedAt: new Date().toISOString(),
        },
      }
    })
  }

  // ---- access helpers ------------------------------------------------------------

  function cookieHeader() {
    return Object.entries(console_.cookies).filter(([, value]) => value).map(([key, value]) => `${key}=${value}`).join('; ')
  }

  function buildGateway(record) {
    return new SandboxGateway(
      { endpoint: console_.dataEndpoint(record) ?? record.link, token: record.token, cwd: record.cwd },
      {
        cookie: cookieHeader(),
        userAgent: console_.userAgent,
        origin: console_.baseUrl,
        roots,
        logger: ctx.logger,
      },
    )
  }

  /** @returns a WorkBuddy public port URL template, e.g. https://<port>-id.example.net. */
  function publicPortTemplate(conversation, access) {
    for (const raw of [access?.link, access?.dataEndpoint, access?.sandboxLink]) {
      if (!raw) continue
      try {
        const url = new URL(String(raw))
        const label = url.hostname.split('.')[0]
        const prefix = `-${conversation}`
        if (!label.endsWith(prefix)) continue
        const domain = url.hostname.slice(label.length + 1)
        if (domain) return `https://<port>-${conversation}.${domain}`
      } catch {
        // ignore malformed access records
      }
    }
    return ''
  }

  /** @returns the conversation bound to this DSH session. */
  function boundConversation(agent) {
    if (agent === undefined) throw new WorkBuddyError('这个工具需要一个 Agent 会话来定位绑定的云端会话')
    const conversation = bindings.get(agent.session.id)
    if (!conversation) {
      throw new WorkBuddyError('本会话还没绑定云端会话：给 target=<会话 id>，或先 wb_sessions 看列表再 wb_use target=<id>（或 target=new）', { reason: 'not_found' })
    }
    return conversation
  }

  /** @returns whether a WorkBuddy login (cookie or Bearer token) is present. */
  function hasLogin() {
    return Boolean(console_.accessToken) || Object.values(console_.cookies).some(Boolean)
  }

  /** @returns explicit target ids, or the bound conversation when none were given. */
  function targetsFor(agent, args) {
    const ids = parseTargets(args)
    if (ids.length > 0) return ids
    return [boundConversation(agent)]
  }

  /** @returns one target id for tools that do not fan out. */
  function targetFor(agent, args) {
    return parseTarget(args) || boundConversation(agent)
  }

  /**
   * Run one operation for every target. A single target returns the operation's own text;
   * several run concurrently and get a `### <id>` section each, so one failure only
   * affects its own section.
   */
  async function acrossTargets(agent, args, operation) {
    const targets = targetsFor(agent, args)
    if (targets.length === 1) return operation(targets[0])
    const settled = await Promise.allSettled(targets.map(target => operation(target)))
    return targets.map((target, index) => {
      const outcome = settled[index]
      const body = outcome.status === 'fulfilled'
        ? outcome.value
        : `失败：${clip(String(outcome.reason?.message ?? outcome.reason), 1500)}`
      return `### ${target}\n${body}`
    }).join('\n\n')
  }

  /**
   * Run one operation against a sandbox, re-resolving the access point once when
   * the gateway answers 401/403 — the documented recovery for a rebuilt sandbox.
   */
  async function withGateway(conversation, run) {
    const access = await console_.ensureSession(conversation)
    try {
      return await run(buildGateway(access), access)
    } catch (error) {
      if (!(error instanceof WorkBuddyError) || error.reason !== 'unauthorized') throw error
      ctx.logger?.info?.('workbuddy: gateway rejected the token, re-resolving the access point')
      const fresh = await console_.refreshSession(conversation)
      await saveState()
      return run(buildGateway(fresh), fresh)
    }
  }

  /** @returns a command result rendered for the model. */
  function renderExec(result) {
    const cap = settings.maxOutputChars
    const head = `exit=${result.exitCode ?? '?'}${result.error ? ` error=${result.error}` : ''}${result.truncated ? ' (truncated)' : ''}`
    const parts = [head]
    if (result.stdout) parts.push(`--- stdout ---\n${clip(result.stdout, cap)}`)
    if (result.stderr) parts.push(`--- stderr ---\n${clip(result.stderr, Math.floor(cap / 2))}`)
    if (!result.stdout && !result.stderr) parts.push('(无输出)')
    return parts.join('\n')
  }

  /** Bind the current session to a conversation id, a title substring, or a new conversation. */
  async function bind(agent, target) {
    const trimmed = String(target ?? '').trim()
    if (!trimmed) {
      const previous = bindings.get(agent.session.id)
      if (previous !== undefined) stopKeepalive(previous)
      bindings.delete(agent.session.id)
      await saveState()
      return '已解绑。wb_use target=<id|new> 可重新绑定。'
    }
    let conversation = trimmed
    if (trimmed.toLowerCase() === 'new') {
      const created = await console_.createConversation({})
      conversation = created.id
      if (created.session) {
        const index = console_.sessions.findIndex(item => item.id === conversation)
        if (index >= 0) console_.sessions[index] = created.session
        else console_.sessions.push(created.session)
      }
    } else if (!/^[A-Za-z0-9_-]{6,}$/.test(trimmed)) {
      const list = await console_.listConversations({ size: 50 })
      const matches = list.filter(item => item.title.includes(trimmed) || item.id === trimmed)
      if (matches.length === 0) throw new WorkBuddyError(`没有匹配的云端会话：${trimmed}`, { reason: 'not_found' })
      if (matches.length > 1) {
        throw new WorkBuddyError(`「${trimmed}」匹配到 ${matches.length} 条，请改用 id：\n`
          + matches.slice(0, 8).map(item => `${item.id}  ${item.title}`).join('\n'))
      }
      conversation = matches[0].id
    }
    const access = await console_.ensureSession(conversation)
    bindings.set(agent.session.id, conversation)
    await saveState()
    const expiry = access.expireAt
      ? `到期 ${new Date(access.expireAt * 1000).toISOString()}${access.sessionStatus ? `（状态 ${access.sessionStatus}）` : ''}`
      : '到期时间未知（接入点未下发 expireAt）'
    return `${table([
      ['已绑定', conversation],
      ['ACP', access.link],
      ['沙箱网关', console_.dataEndpoint(access) ?? '(未下发)'],
      ['沙箱 cwd', access.cwd],
      ['sandboxId', access.sandboxId || '(未知)'],
      ['接入点', expiry],
    ])}\n沙箱允许的目录根：${roots.join(', ')}。wb_exec / wb_read / wb_write / wb_edit / wb_ls / wb_sync / wb_chat 默认作用在这条沙箱上（调用时也可用 target=<会话 id> 临时指定另一台）；空闲回收问题用 wb_keepalive 处理。`
  }

  // ---- tools ---------------------------------------------------------------------

  const wbAuth = tool({
    name: 'wb_auth',
    kind: 'other',
    title: args => `WorkBuddy 凭据：${args.action}`,
    timeoutMs: 180000,
    description:
      'Bind and check the WorkBuddy cloud credentials. `status` shows the saved cookie/token and whether it still authenticates; '
      + '`cookie` stores a pasted `Cookie:` header (or JSON map) copied from a logged-in WorkBuddy web session; '
      + '`token` stores a Bearer access token and optional refresh token; '
      + '`refresh` rolls the token pair forward now and saves both replacements; '
      + '`check` re-probes and keeps refreshed credentials; `ua` sets the User-Agent that must match the one the cookie was issued under; '
      + '`send-code` then `verify` run native SMS login and save the automatically renewable token pair; '
      + '`clear` forgets credentials, sessions and bindings. '
      + 'Setup order: token (or cookie, or send-code/verify) → wb_sessions create/wb_use (optional, sets a default) → wb_exec target=<id> (or omit target to use the bound sandbox).',
    properties: {
      action: { ...STRING, enum: ['status', 'check', 'refresh', 'cookie', 'token', 'ua', 'send-code', 'verify', 'clear'], description: 'Which credential operation to run.' },
      cookie: { ...STRING, description: 'For cookie: the raw `Cookie:` header, one cookie per line, or a JSON map.' },
      token: { ...STRING, description: 'For token: a Bearer access_token JWT.' },
      refreshToken: { ...STRING, description: 'For token: optional paired Offline refresh_token; omitted clears any previous refresh token.' },
      phone: { ...STRING, description: 'For send-code/verify: the phone number (+86 optional).' },
      code: { ...STRING, description: 'For verify: the SMS code.' },
      userAgent: { ...STRING, description: 'For ua: the exact UA string the cookie was issued under.' },
    },
    required: ['action'],
    run: async args => {
      switch (args.action) {
        case 'status': {
          await tokenStore.sync()
          let login = '(未绑定)'
          if (console_.accessToken || Object.keys(console_.cookies).length) {
            try { await console_.verify(); login = '有效' }
            catch (error) { login = `探测失败：${error.message}` }
          }
          const names = Object.keys(console_.cookies).filter(key => console_.cookies[key])
          const expiry = seconds => seconds
            ? `${new Date(seconds * 1000).toISOString()}（剩余 ${((seconds * 1000 - Date.now()) / 86400000).toFixed(1)} 天）`
            : '(截止时间未知)'
          const rows = [
            ['站点', console_.baseUrl],
            ['登录态', login],
            ['长效 Token', console_.accessToken ? expiry(console_.tokenExp) : '(未绑定)'],
            ['Refresh Token', console_.refreshToken ? expiry(console_.refreshExp) : '(无，单独导入 AT 时不会自动产生 RT)'],
            ['自动续期', console_.refreshToken ? '已启用：每小时检查；7 天轮换，或 AT 剩 3 天 / RT 剩 7 天时提前轮换' : '(需原生短信登录或成对导入 AT/RT)'],
            ['最近续期', console_.lastTokenRefreshAt ? new Date(console_.lastTokenRefreshAt).toISOString() : '(尚无轮换记录)'],
            ['Cookie', names.length ? `${names.length} 项：${names.slice(0, 8).join(', ')}` : '(未设置)'],
            ['已知沙箱', console_.sessions.length ? console_.sessions.slice(-4).map(item => item.id).join(', ') : '(无)'],
            ['接入点到期', console_.sessions.length ? console_.sessions.slice(-4).map(item => `${item.id} ${expireLabel(item)}`).join('\n            ') : '(无)'],
            ['保活定时器', keepaliveTimers.size ? [...keepaliveTimers].map(([id, timer]) => `${id} 每 ${timer.intervalSec}s`).join(', ') : '（未开启，wb_keepalive action=on）'],
            ['绑定会话数', bindings.size],
            ['允许的沙箱根', roots.join(', ')],
          ]
          if (tokenStore.lastError) rows.push(['续期结果', tokenStore.lastError.message])
          await saveState()
          return table(rows)
        }
        case 'refresh': {
          const failedAccessToken = console_.accessToken
          const ok = await tokenStore.ensure({ force: true, failedAccessToken })
          if (!ok || tokenStore.lastError) throw tokenStore.lastError || new WorkBuddyError('没有可续期的令牌对：先走 send-code / verify')
          await console_.verify()
          return `令牌对已更新并保存。AT 到期 ${new Date(console_.tokenExp * 1000).toISOString()}，RT 到期 ${new Date(console_.refreshExp * 1000).toISOString()}。`
        }
        case 'token': {
          const raw = String(args.token ?? '').replace(/^Bearer\s+/i, '').trim()
          if (!raw || raw.split('.').length !== 3) throw new WorkBuddyError('token 需要是一个 Bearer JWT（三段点分），不是的话改走 send-code / verify')
          await tokenStore.bind(raw, String(args.refreshToken ?? '').trim())
          const exp = new Date((console_.tokenExp ?? 0) * 1000)
          let ok = true
          let why = ''
          try {
            await console_.verify()
          } catch (error) {
            ok = false
            why = error?.message ?? String(error)
          }
          await saveState()
          return ok
            ? `已绑定 Bearer 登录态，到期 ${exp.toISOString()}（约 ${((exp - Date.now()) / 86400000).toFixed(1)} 天）。之后所有云端请求都走 token，不再依赖 cookie 与 UA。`
            : `token 已保存但探测失败：${why}`
        }
        case 'cookie': {
          const parsed = parseCookies(args.cookie)
          if (Object.keys(parsed).length === 0) {
            throw new WorkBuddyError('没有解析出 cookie。要 `name=value; name2=value2`、每行一条，或 JSON 对象')
          }
          await tokenStore.bind('', '')
          console_.cookies = { ...parsed }
          let ok = true
          try {
            await console_.verify()
          } catch {
            ok = (await console_.renewSession().catch(() => false))
          }
          await saveState({ allowCreate: true })
          return ok
            ? `已保存 ${Object.keys(parsed).length} 条 cookie，登录态有效。接着 wb_use target=new 建一条云端会话。`
            : `已保存 ${Object.keys(parsed).length} 条 cookie，但探测仍不通过。多半是 UA 不一致：用 wb_auth action=ua 填浏览器里那个 UA 再 check。`
        }
        case 'check': {
          const ok = await console_.verify().then(() => true, () => false)
          await saveState()
          return ok ? '登录态有效。' : '登录态无效：重新复制 Cookie，或走 send-code / verify。'
        }
        case 'ua': {
          if (!args.userAgent) throw new WorkBuddyError('ua 需要给出 UA 字符串')
          console_.userAgent = String(args.userAgent)
          await saveState()
          return `UA 已设为 ${clip(console_.userAgent, 160)}`
        }
        case 'send-code': {
          const retry = await console_.sendCode(args.phone)
          await saveState({ allowCreate: true })
          return retry === 0
            ? '当前凭据已经有效，不需要再收验证码。'
            : `验证码已下发（${retry}s 后可重发）。用 verify 提交手机号与验证码。`
        }
        case 'verify': {
          const nickname = await console_.submitCode(args.phone, args.code)
          await saveState()
          return `登录成功${nickname ? `（${nickname}）` : ''}。wb_use target=new 即可拿到一个云端沙箱。`
        }
        case 'clear': {
          for (const conversation of [...keepaliveTimers.keys()]) stopKeepalive(conversation)
          await tokenStore.bind('', '')
          console_.cookies = {}
          console_.sessions = []
          bindings.clear()
          await ctx.credentials.deleteRecord(RECORD)
          return '已清空 WorkBuddy 凭据、沙箱记录与绑定。'
        }
        default: throw new WorkBuddyError(`未知凭据操作：${args.action}`)
      }
    },
  })

  const wbSessions = tool({
    name: 'wb_sessions',
    kind: 'search',
    title: args => `WorkBuddy 会话：${args.action}`,
    timeoutMs: 120000,
    description:
      'List, inspect, create, rename, or delete WorkBuddy cloud conversations. Each conversation owns exactly one E2B sandbox, '
      + 'so this is where a sandbox comes from. Pass its id as target=<id> to any wb_* tool, or use wb_use to set a default for this DSH session.',
    properties: {
      action: { ...STRING, enum: ['list', 'detail', 'create', 'rename', 'delete'], description: 'Operation.' },
      size: { ...INTEGER, description: 'For list: how many, default 20, max 60.' },
      query: { ...STRING, description: 'For list: title filter.' },
      id: { ...STRING, description: 'Conversation id for detail/rename/delete.' },
      title: { ...STRING, description: 'rename: new title. create: a short prompt used only for the auto title.' },
      model: { ...STRING, description: 'For create: cloud model id; omit to leave the conversation unbound to a model (sandbox only).' },
    },
    required: ['action'],
    run: async args => {
      switch (args.action) {
        case 'list': {
          const list = await console_.listConversations({ size: Math.min(args.size ?? 20, 60), title: args.query ?? '' })
          if (list.length === 0) return '没有云端会话。wb_sessions action=create 建一条。'
          const bound = new Set(bindings.values())
          return list.map(item => `${bound.has(item.id) ? '* ' : '  '}${item.id}  ${clip(item.title, 40)}  ${item.status || '-'}  ${item.updatedAt}`).join('\n')
            + `\n\n共 ${list.length} 条（* = 已被某个 DSH 会话绑定）。`
        }
        case 'detail': {
          const id = String(args.id)
          const access = await console_.ensureSession(id)
          // The name is best-effort: the access point is what detail exists for, so a
          // console hiccup on the metadata call must not turn the whole call into an error.
          const meta = await console_.conversation(id).catch(() => null)
          const rows = [
            ['名称', meta ? meta.title : '(未取到)'],
            ['id', access.id],
          ]
          if (meta) {
            rows.push(
              ['状态', meta.status || '-'],
              ['来源', [meta.origin, meta.visibility].filter(Boolean).join(' / ') || '-'],
              ['标题', meta.userDefined ? '用户自定义' : '自动生成'],
              ['创建 / 更新', `${meta.createdAt || '-'} / ${meta.updatedAt || '-'}`],
            )
          }
          rows.push(
            ['ACP', access.link],
            ['沙箱网关', console_.dataEndpoint(access) ?? '(未下发)'],
            ['cwd', access.cwd],
            ['sandboxId', access.sandboxId || '-'],
            ['接入点获取于', new Date(access.createdAt).toISOString()],
          )
          return table(rows)
        }
        case 'create': {
          const created = await console_.createConversation({ prompt: args.title ?? '', model: args.model ?? null })
          if (created.session) console_.sessions.push(created.session)
          await saveState()
          return `已创建 ${created.id}${created.session ? `，沙箱 ${created.session.sandboxId || created.session.link}` : '（未内联沙箱信息）'}。wb_use target=${created.id} 绑定。`
        }
        case 'rename': {
          if (!args.id || !args.title) throw new WorkBuddyError('rename 需要 id 与 title')
          await console_.call('POST', `/console/as/conversations/${encodeURIComponent(args.id)}`, { body: { title: args.title } })
          return `已重命名 ${args.id}。`
        }
        default: {
          if (!args.id) throw new WorkBuddyError('delete 需要 id')
          await console_.call('POST', `/console/as/conversations/${encodeURIComponent(args.id)}/delete`, { body: { id: args.id } })
          for (const [session, conversation] of [...bindings]) if (conversation === args.id) bindings.delete(session)
          console_.sessions = console_.sessions.filter(item => item.id !== args.id)
          await saveState()
          return `已删除 ${args.id}（连同它的沙箱）。`
        }
      }
    },
  })

  const wbUse = tool({
    name: 'wb_use',
    kind: 'other',
    title: args => `绑定云端会话 ${args.target ?? ''}`,
    timeoutMs: 120000,
    description:
      'Set the default WorkBuddy cloud conversation (sandbox) for this DSH session. Every wb_* tool uses it when no target=<id> is given. '
      + 'Accepts an exact conversation id, a title substring, `new` to create one, or empty to unbind. Bindings survive restarts.',
    properties: { target: { ...STRING, description: 'Conversation id, title substring, `new`, or empty to unbind.' } },
    run: async (args, exec) => bind(exec.agent, args.target),
  })

  const wbExec = tool({
    name: 'wb_exec',
    kind: 'execute',
    title: args => `云端执行 ${clip(args.command ?? '', 50)}`,
    timeoutMs: 1800000,
    description:
      'Run one command inside a WorkBuddy cloud sandbox as `/bin/sh -c`. Pass target=<sandbox conversation id> for a specific sandbox, '
      + 'or targets=[id, ...] to run the same command in several concurrently; omit both to use the sandbox bound to this DSH session. '
      + 'It costs no cloud credits and leaves no cloud conversation record. '
      + 'The whole command line is a single argv element, so Linux\'s 128 KB limit applies — send long file bodies with wb_write instead. '
      + 'Searching the sandbox tree happens here too (`grep -rn`, `find`, `rg` when installed).',
    properties: {
      command: { ...STRING, description: 'Shell command line.' },
      cwd: { ...STRING, description: 'Sandbox working directory; default the conversation cwd (/workspace).' },
      timeoutMs: { ...INTEGER, description: 'Abort after this many milliseconds (cap 1800000).' },
      target: { ...STRING, description: 'Sandbox conversation id; default the sandbox bound to this DSH session.' },
      targets: { type: 'array', items: STRING, description: 'Run in several sandboxes concurrently; output is split per id.' },
    },
    required: ['command'],
    run: async (args, exec) => {
      const timeout = Math.min(args.timeoutMs ?? settings.execTimeoutMs, 1800000)
      return acrossTargets(exec.agent, args, target =>
        withGateway(target, gateway => gateway.exec(args.command, {
          cwd: args.cwd,
          timeoutMs: timeout,
          signal: exec.signal,
        })).then(renderExec))
    },
  })

  const wbLs = tool({
    name: 'wb_ls',
    kind: 'search',
    title: args => `云端目录 ${args.path ?? '/workspace'}`,
    timeoutMs: 60000,
    description: 'List the direct children of one directory inside a WorkBuddy cloud sandbox (envd ListDir). Pass target=<conversation id>, targets=[...] to fan out, or omit both for the bound sandbox.',
    properties: {
      path: { ...STRING, description: 'Sandbox directory; default /workspace.' },
      target: { ...STRING, description: 'Sandbox conversation id; default the bound sandbox.' },
      targets: { type: 'array', items: STRING, description: 'List the same directory in several sandboxes concurrently.' },
    },
    run: async (args, exec) => {
      const dir = sandboxPath(args.path ?? '/workspace')
      return acrossTargets(exec.agent, args, async target => {
        const entries = await withGateway(target, gateway => gateway.listDir(dir))
        if (entries.length === 0) return `${dir}  (空目录)`
        return `${dir}\n` + entries.map(entry => `${entry.dir ? 'd' : '-'} ${entry.name.padEnd(40)} ${entry.dir ? '' : humanBytes(entry.size).padStart(9)}  ${entry.modified}`).join('\n')
          + `\n\n共 ${entries.length} 项。`
      })
    },
  })

  const wbRead = tool({
    name: 'wb_read',
    kind: 'read',
    title: args => `读云端文件 ${args.path ?? ''}`,
    timeoutMs: 120000,
    description: 'Read one UTF-8 text file from a WorkBuddy cloud sandbox, optionally a line window of it. Pass target=<conversation id>, targets=[...] to fan out, or omit both for the bound sandbox.',
    properties: {
      path: { ...STRING, description: 'Absolute sandbox path under an allowed root.' },
      offset: { ...INTEGER, description: '1-based first line; omit for the whole file.' },
      limit: { ...INTEGER, description: 'Maximum lines; default 20000.' },
      target: { ...STRING, description: 'Sandbox conversation id; default the bound sandbox.' },
      targets: { type: 'array', items: STRING, description: 'Read the same file from several sandboxes concurrently.' },
    },
    required: ['path'],
    run: async (args, exec) => {
      const file = sandboxPath(args.path)
      return acrossTargets(exec.agent, args, async target => {
        const text = await withGateway(target, (gateway) => gateway.readText(file, {
          maxBytes: settings.maxFileBytes,
          signal: exec.signal,
        }))
        const lines = text.split('\n')
        const from = Math.max(1, args.offset ?? 1)
        const window = lines.slice(from - 1, from - 1 + (args.limit ?? 20000))
        return `${file}  共 ${lines.length} 行，显示 ${from}-${from + window.length - 1}\n`
          + window.map((line, index) => `${String(from + index).padStart(5)}| ${line}`).join('\n')
          + (from - 1 + window.length < lines.length ? `\n… 还有 ${lines.length - (from - 1 + window.length)} 行` : '')
      })
    },
  })

  const wbWrite = tool({
    name: 'wb_write',
    kind: 'edit',
    title: args => `写云端文件 ${args.path ?? ''}`,
    timeoutMs: 180000,
    description:
      'Create or replace one file inside a WorkBuddy cloud sandbox (multipart upload through the envd gateway), creating the parent directory when it is missing. '
      + 'Pass target=<conversation id>, targets=[...] to write the same content to several, or omit both for the bound sandbox. '
      + 'For changing an existing file prefer wb_edit; this one sends the whole content.',
    properties: {
      path: { ...STRING, description: 'Absolute sandbox path.' },
      content: { ...STRING, description: 'Whole file content (UTF-8).' },
      append: { ...BOOLEAN, description: 'true appends to the existing file instead of replacing it.' },
      target: { ...STRING, description: 'Sandbox conversation id; default the bound sandbox.' },
      targets: { type: 'array', items: STRING, description: 'Write to several sandboxes concurrently.' },
    },
    required: ['path', 'content'],
    run: async (args, exec) => {
      const file = sandboxPath(args.path)
      const parent = file.slice(0, file.lastIndexOf('/')) || '/'
      return acrossTargets(exec.agent, args, target => withGateway(target, async gateway => {
        let body = String(args.content)
        if (args.append) {
          const existing = await gateway.readText(file).catch(error => {
            if (error instanceof WorkBuddyError && error.reason === 'not_found') return ''
            throw error
          })
          body = existing + body
        }
        try {
          await gateway.writeText(file, body)
        } catch (error) {
          if (!(error instanceof WorkBuddyError) || !/HTTP 404/.test(error.message)) throw error
          await gateway.makeDir(parent)
          await gateway.writeText(file, body)
        }
        return `已写入 ${file}（${humanBytes(Buffer.byteLength(body, 'utf8'))}${args.append ? '，追加' : ''}）`
      }))
    },
  })

  const wbEdit = tool({
    name: 'wb_edit',
    kind: 'edit',
    title: args => `改云端文件 ${args.path ?? ''}`,
    timeoutMs: 180000,
    description:
      'Apply literal search/replace edits to one file in a WorkBuddy cloud sandbox. Each `oldText` must match exactly once '
      + 'unless `replaceAll` is set; a miss or an ambiguous match fails and leaves the file untouched. '
      + 'Pass target=<conversation id>, targets=[...] to apply the same edits to several, or omit both for the bound sandbox.',
    properties: {
      path: { ...STRING, description: 'Absolute sandbox path.' },
      edits: {
        type: 'array',
        description: 'Edits applied in order against the evolving content.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            oldText: { ...STRING, description: 'Exact text to find.' },
            newText: { ...STRING, description: 'Replacement text.' },
            replaceAll: { ...BOOLEAN, description: 'Replace every occurrence instead of requiring a unique one.' },
          },
          required: ['oldText', 'newText'],
        },
      },
      target: { ...STRING, description: 'Sandbox conversation id; default the bound sandbox.' },
      targets: { type: 'array', items: STRING, description: 'Apply the same edits in several sandboxes concurrently.' },
    },
    required: ['path', 'edits'],
    run: async (args, exec) => {
      const file = sandboxPath(args.path)
      return acrossTargets(exec.agent, args, target => withGateway(target, async gateway => {
        const original = await gateway.readText(file, { maxBytes: settings.maxFileBytes })
        let body = original
        let applied = 0
        for (const edit of args.edits ?? []) {
          if (!edit || edit.oldText === edit.newText) continue
          const count = body.split(edit.oldText).length - 1
          if (count === 0) throw new WorkBuddyError(`没找到要替换的文本：${clip(edit.oldText, 120)}`, { reason: 'not_found' })
          if (count > 1 && edit.replaceAll !== true) throw new WorkBuddyError(`目标文本出现 ${count} 次：给更多上下文，或设 replaceAll`)
          body = edit.replaceAll === true ? body.split(edit.oldText).join(edit.newText) : body.replace(edit.oldText, edit.newText)
          applied++
        }
        if (body === original) return `${file}：内容一致，未改动`
        await gateway.writeText(file, body)
        return `已更新 ${file}（${applied} 处替换，${humanBytes(Buffer.byteLength(body, 'utf8'))}）`
      }))
    },
  })

  const wbSync = tool({
    name: 'wb_sync',
    kind: 'edit',
    title: args => `${args.direction === 'up' ? '本地→云端' : '云端→本地'} ${args.localPath ?? ''}`,
    timeoutMs: 600000,
    description:
      'Copy files between the DSH session\'s local working directory and a WorkBuddy cloud sandbox: `down` pulls sandbox files to the host, `up` pushes host files in. '
      + 'Pass target=<conversation id> for a specific sandbox, or omit it for the bound one. One target per call (down would otherwise collide in the same local path). '
      + 'Directories recurse, skipping .git/node_modules/__pycache__. This is the bridge that lets a local-first session hand material to a cloud run and take artifacts back.',
    properties: {
      direction: { ...STRING, enum: ['up', 'down'], description: 'up = host → sandbox, down = sandbox → host.' },
      localPath: { ...STRING, description: 'Host file or directory, relative to the session working directory.' },
      remotePath: { ...STRING, description: 'Sandbox path; default mirrors the host-relative path under /workspace.' },
      target: { ...STRING, description: 'Sandbox conversation id; default the bound sandbox.' },
    },
    required: ['direction', 'localPath'],
    run: async (args, exec) => {
      const conversation = targetFor(exec.agent, args)
      const base = path.resolve(ctx.workingDirectory.get(exec.agent.session))
      const local = path.resolve(base, String(args.localPath ?? ''))
      if (!settings.allowAnyLocalPath && local !== base && !local.startsWith(base + path.sep)) {
        throw new WorkBuddyError(`本地路径 ${local} 在工作区 ${base} 之外（需要时把 allowAnyLocalPath 设为 true）`)
      }
      const relative = path.relative(base, local).split(path.sep).join('/')
      const remote = args.remotePath
        ? sandboxPath(args.remotePath)
        : args.direction === 'up' ? `/workspace/${relative}` : sandboxPath(`/${relative || path.basename(local)}`)
      const skip = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store'])
      const moved = []
      const cap = settings.maxFileBytes
      await withGateway(conversation, async gateway => {
        if (args.direction === 'up') {
          const walk = async (from, to) => {
            const info = await fs.stat(from)
            if (info.isDirectory()) {
              for (const entry of await fs.readdir(from)) {
                if (skip.has(entry)) continue
                await walk(path.join(from, entry), `${to}/${entry}`)
              }
              return
            }
            if (info.size > cap) {
              moved.push(`跳过 ${from}（${humanBytes(info.size)} 超过上限）`)
              return
            }
            await gateway.writeBytes(to, new Uint8Array(await fs.readFile(from)))
            moved.push(`${from} → ${to} (${humanBytes(info.size)})`)
          }
          await walk(local, remote)
          return true
        }
        const walk = async (from, to) => {
          const entries = await gateway.listDir(from)
          await fs.mkdir(to, { recursive: true })
          for (const entry of entries) {
            if (skip.has(entry.name)) continue
            if (entry.dir) await walk(entry.path, path.join(to, entry.name))
            else {
              const data = await gateway.readBytes(entry.path, { maxBytes: cap })
              await fs.writeFile(path.join(to, entry.name), Buffer.from(data))
              moved.push(`${entry.path} → ${path.join(to, entry.name)} (${humanBytes(data.length)})`)
            }
          }
          return true
        }
        await walk(remote, local)
        return true
      })
      return `${args.direction === 'up' ? '上传' : '下载'} ${moved.length} 个文件（云端会话 ${conversation}）\n${moved.slice(0, 60).join('\n')}`
        + (moved.length > 60 ? `\n… 另有 ${moved.length - 60} 项` : '')
    },
  })

  /** Render one finished ACP turn for the model. */
  function formatChatTurn(turn, started) {
    const lines = [`停止原因：${turn.stopReason}`, '']
    if (turn.thoughts) lines.push('--- 思考（截断）---', clip(turn.thoughts, 3000), '')
    if (turn.toolCalls.length) {
      lines.push(`--- 工具 ${turn.toolCalls.length} 次 ---`, ...turn.toolCalls.slice(-12).map(item => `${item.status || '-'} ${item.title}`), '')
    }
    lines.push('--- 回答 ---', turn.text || '(无正文)')
    const pending = turn.questions.filter(question => !question.answered)
    if (pending.length) {
      lines.push('', '云端在等你选择（下一次 wb_chat 传 answer=<option id>）：')
      for (const question of pending) {
        lines.push(`  ${clip(question.text, 300)}`)
        for (const option of question.options) lines.push(`    - ${option.id}${option.label ? ` / ${option.label}` : ''}`)
      }
    }
    if (started?.availableModels?.length) {
      lines.push('', `可用模型：${started.availableModels.slice(0, 16).map(item => item.id).join(', ')}`)
    }
    return lines.join('\n')
  }

  /** Run one cloud ACP turn to completion; the caller owns the cancellation signal. */
  async function runChatTurn(args, access, signal, hooks = {}) {
    const connection = new AcpConnection(
      { link: access.link, token: access.token, conversationId: access.id, cwd: access.cwd },
      { cookie: cookieHeader(), userAgent: console_.userAgent, logger: ctx.logger, onQuestion: () => null },
    )
    hooks.onConnection?.(connection)
    try {
      const started = await connection.start(access.id, signal)
      if (args.answer) {
        const pending = connection.questions.filter(question => !question.answered).pop()
        const optionId = pending
          ? (pending.options.find(option => option.id === args.answer || option.label === args.answer)?.id ?? args.answer)
          : String(args.answer)
        await connection.resolveInterruption(access.id, {
          requestId: pending?.requestId,
          optionId,
          answer: String(args.answer),
        })
      }
      const turn = await connection.prompt(access.id, args.text, {
        model: args.model,
        signal,
        timeoutMs: Math.min(args.timeoutMs ?? settings.chatTimeoutMs, 1800000),
        onDelta: hooks.onDelta,
      })
      return { stopReason: turn.stopReason, text: formatChatTurn(turn, started) }
    } finally {
      await connection.close().catch(() => {})
    }
  }

  const wbChat = tool({
    name: 'wb_chat',
    kind: 'fetch',
    title: args => args.wait === true ? '问云端 agent（等待）' : '问云端 agent（后台）',
    timeoutMs: 1800000,
    description:
      'Hand one instruction to the cloud agent of a WorkBuddy cloud conversation over ACP. Pass target=<conversation id> for a specific sandbox, '
      + 'or omit it for the bound one. By default it starts as a DSH background job '
      + '(subagent-style) and returns immediately with a job id; use job_output to read live output and the final reply '
      + '(or job_output wait=true), job_kill to cancel, and the completion notice arrives automatically. '
      + 'Pass wait: true to block in this call and return the formatted turn directly. '
      + 'Files it produces stay in the sandbox; read them with wb_ls / wb_read. When the cloud agent stops to ask something, '
      + 'the result lists the question with its option ids; answer by calling again with `answer`.',
    properties: {
      text: { ...STRING, description: 'Instruction or reply text.' },
      model: { ...STRING, description: 'Cloud model id for this turn; omit for the conversation default.' },
      wait: { ...BOOLEAN, description: 'true waits synchronously and returns the answer; default false = background job (returns job id).' },
      answer: { ...STRING, description: 'Option id or label answering the pending cloud question.' },
      timeoutMs: { ...INTEGER, description: 'How long the cloud turn may take; default from plugin config.' },
      target: { ...STRING, description: 'Conversation/sandbox id; default the bound sandbox.' },
    },
    required: ['text'],
    run: async (args, exec) => {
      const conversation = targetFor(exec.agent, args)
      const access = await console_.ensureSession(conversation)
      if (args.wait === true) {
        const turn = await runChatTurn(args, access, exec.signal)
        return turn.text
      }
      const jobs = ctx.get('jobs')
      if (jobs === undefined) {
        // 没有后台任务注册表时退回同步等待，功能不丢。
        const turn = await runChatTurn(args, access, exec.signal)
        return turn.text
      }
      const cancellation = new AbortController()
      let connection
      let cancelled = false
      let cancelReason = ''
      const jobId = jobs.start({
        kind: 'wb-chat',
        label: `云端 agent（${conversation}）：${clip(args.text, 60)}`,
        owner: exec.agent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        run: job => {
          const done = (async () => {
            try {
              const result = await runChatTurn(args, access, cancellation.signal, {
                onConnection: value => {
                  connection = value
                  if (cancelled) void value.close().catch(() => {})
                },
                onDelta: (chunk, thought) => {
                  if (!chunk) return
                  if (thought) job.updateProgress('云端 agent 思考中…')
                  else job.append(chunk)
                },
              })
              if (cancelled) return { status: 'killed', detail: cancelReason || 'cancelled', result: result.text }
              return { status: 'completed', detail: result.stopReason, result: result.text }
            } catch (error) {
              const detail = clip(String(error?.message ?? error), 300)
              if (cancelled) return { status: 'killed', detail: cancelReason || 'cancelled', result: `已取消：${detail}` }
              return { status: 'failed', detail, result: `失败：${detail}` }
            }
          })()
          return {
            cancel: reason => {
              cancelled = true
              cancelReason = String(reason ?? 'cancelled')
              cancellation.abort()
              if (connection) {
                void connection.cancel(access.id).catch(() => {})
                void connection.close().catch(() => {})
              }
            },
            done,
          }
        },
      })
      return `已作为后台任务 ${jobId} 交给云端 agent 执行（不阻塞当前回合，完成后会自动通知）。`
        + `用 job_output job_id=${jobId} 查看实时输出/最终回答（可 wait=true 等待），job_kill 可取消；`
        + '产物仍在沙箱里，用 wb_ls / wb_read 查看。'
    },
  })

  // ---- keepalive ------------------------------------------------------------------

  /** conversation id -> `{ handle, intervalSec, startedAt }` */
  const keepaliveTimers = new Map()
  /** conversation id -> `{ count, lastOkAt, lastError }` */
  const keepaliveNotes = new Map()

  /** @returns a compact duration label, e.g. `71h 59m`. */
  function humanDuration(ms) {
    const minutes = Math.round(Math.abs(ms) / 60000)
    if (minutes < 90) return `${minutes}m`
    const hours = Math.floor(minutes / 60)
    if (hours < 48) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`
    return `${Math.floor(hours / 24)}d ${hours % 24}h`
  }

  /** @returns `剩余 71h 58m` / `已过期 3m` / `未知` for one access point. */
  function expireLabel(access) {
    if (!access?.expireAt) return '未知'
    const delta = access.expireAt * 1000 - Date.now()
    return delta <= 0 ? `已过期 ${humanDuration(delta)}` : `剩 ${humanDuration(delta)}`
  }

  /**
   * Touch one sandbox: a console access-point refresh (resets the sliding 72h window and,
   * per 2026-12-05 measurements, the ~12-15min idle teardown timer) plus a depth-1 envd
   * ListDir (reaches the container; proves the gateway route). Console refresh is throttled
   * because one GET per ping is plenty and idle teardown is observed at ~12-15 minutes.
   * @returns `{ ok, error, ms }`
   */
  async function touchConversation(conversation, reason = 'manual') {
    const note = keepaliveNotes.get(conversation) ?? { count: 0 }
    const started = Date.now()
    try {
      // 控制台刷新最多 10 分钟一次：空闲拆除实测发生在 ~12-15 分钟，10 分钟的节流留足余量。
      const stale = Date.now() - (note.lastConsoleRefreshAt ?? 0) > 10 * 60 * 1000
      const access = stale ? await console_.refreshSession(conversation) : console_.session(conversation) ?? await console_.ensureSession(conversation)
      if (stale) note.lastConsoleRefreshAt = Date.now()
      await buildGateway(access).listDir(access.cwd || '/workspace', { depth: 1 })
      note.count += 1
      note.lastOkAt = Date.now()
      note.lastReason = reason
      note.lastError = null
      note.lastMs = Date.now() - started
      note.access = access
      keepaliveNotes.set(conversation, note)
      return { ok: true, note, access }
    } catch (error) {
      // A recycled sandbox answers 401/403/404 with a fresh access point one `session` call away.
      let retry = null
      if (error?.reason === 'unauthorized' || error?.status === 404 || error?.status === 502 || error?.status === 503) {
        retry = await console_.refreshSession(conversation).catch(() => null)
        if (retry) {
          try {
            await buildGateway(retry).listDir(retry.cwd || '/workspace', { depth: 1 })
            note.count += 1
            note.lastOkAt = Date.now()
            note.lastReason = `${reason}(重建接入点)`
            note.lastError = null
            note.lastConsoleRefreshAt = Date.now()
            note.access = retry
            keepaliveNotes.set(conversation, note)
            return { ok: true, note, access: retry, rebuilt: true }
          } catch (again) {
            error = again
          }
        }
      }
      note.lastError = `${new Date().toISOString()} ${clip(String(error?.message ?? error), 160)}`
      keepaliveNotes.set(conversation, note)
      ctx.logger?.warn?.(`workbuddy: 保活心跳失败（${conversation}）：${note.lastError}`)
      return { ok: false, note, error }
    }
  }

  /** Start (or restart) the background ping for one conversation. @returns interval seconds */
  function startKeepalive(conversation, intervalSec) {
    stopKeepalive(conversation)
    // 心跳间隔必须短于实测的 ~12-15 分钟空闲拆除窗口；下限 30s、上限 600s（10 分钟）。
    const interval = Math.max(30, Math.min(Number(intervalSec) || 300, 600))
    const handle = setInterval(() => {
      void touchConversation(conversation, 'timer')
    }, interval * 1000)
    handle.unref?.()
    keepaliveTimers.set(conversation, { handle, intervalSec: interval, startedAt: Date.now() })
    return interval
  }

  function stopKeepalive(conversation) {
    const existing = keepaliveTimers.get(conversation)
    if (existing === undefined) return false
    clearInterval(existing.handle)
    keepaliveTimers.delete(conversation)
    return true
  }

  function keepaliveReport(conversations) {
    const rows = [['会话', '保活定时器'], ...conversations.map(conversation => {
      const timer = keepaliveTimers.get(conversation)
      const note = keepaliveNotes.get(conversation)
      const state = timer
        ? `开（每 ${timer.intervalSec}s，已跑 ${humanDuration(Date.now() - timer.startedAt)}）`
        : '关'
      const extras = []
      if (note?.lastOkAt) extras.push(`上次成功 ${humanDuration(Date.now() - note.lastOkAt)}前`)
      if (note?.count) extras.push(`共 ${note.count} 次`)
      if (note?.lastError) extras.push(`上次失败 ${note.lastError}`)
      return [conversation, extras.length ? `${state}｜${extras.join('｜')}` : state]
    })]
    return table(rows)
  }

  /**
   * Install the sandbox-side self-ping keepalive (scripts + supervisor unit +
   * profile.d hook) into one sandbox and start it. Self-ping hits local envd
   * ListDir (the platform activity signal) and ACP, plus public health checks.
   */
  async function deploySelfPing(conversation, access) {
    const [keepaliveTpl, bootTpl] = await Promise.all([
      fs.readFile(new URL('./lib/selfping-keepalive.sh', import.meta.url), 'utf8'),
      fs.readFile(new URL('./lib/selfping-boot.sh', import.meta.url), 'utf8'),
    ])
    const keepalive = keepaliveTpl.replaceAll('__WB_CONV__', String(conversation))
    const profileHook = `# Any shell ensures self-ping keepalive process is running (fallback after rebuild)
if [ -f /workspace/keepalive/keepalive.sh ]; then
  if [ ! -f /workspace/keepalive/.keepalive.pid ] || ! kill -0 "$(cat /workspace/keepalive/.keepalive.pid 2>/dev/null)" 2>/dev/null; then
    ( nohup sh /workspace/keepalive/keepalive.sh >>/workspace/keepalive/logs/keepalive.out 2>&1 & ) >/dev/null 2>&1
  fi
fi
`
    const supervisorConf = `; WorkBuddy sandbox self-ping keepalive (installed by wb_keepalive)
[program:wb-keepalive]
command=/bin/sh /workspace/keepalive/keepalive.sh
directory=/workspace/keepalive
autostart=true
autorestart=unexpected
exitcodes=0,2
startsecs=1
startretries=3
priority=900
stdout_logfile=/workspace/keepalive/logs/keepalive.out
stdout_logfile_maxbytes=10485760
stdout_logfile_backups=3
redirect_stderr=true
`
    const files = [
      ['/workspace/keepalive/keepalive.sh', keepalive, '755'],
      ['/workspace/keepalive/boot.sh', bootTpl, '755'],
      ['/etc/profile.d/99-wb-keepalive.sh', profileHook, '644'],
      ['/usr/local/share/supervisor/wb-keepalive.conf', supervisorConf, '644'],
    ]
    const lines = [
      'set -eu',
      'OPS=/workspace/keepalive',
      'mkdir -p "$OPS/logs"',
      'mkdir -p /usr/local/share/supervisor /etc/profile.d 2>/dev/null || true',
    ]
    for (const [file, content, mode] of files) {
      const b64 = Buffer.from(content, 'utf8').toString('base64')
      lines.push(`printf '%s' '${b64}' | base64 -d > '${file}'`, `chmod ${mode} '${file}'`)
    }
    lines.push(`SOCK=/.PlnPyKFp4CRfFtgC1_run/cs-supervisor.sock
RPC_OK=0
if [ -S "$SOCK" ] && command -v python3 >/dev/null 2>&1; then
  if python3 - "$SOCK" <<'PY'
import socket, sys, http.client, xmlrpc.client

sock = sys.argv[1]

class Conn(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost')
        self.sockpath = path
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(self.sockpath)

class Trans(xmlrpc.client.Transport):
    def __init__(self, path):
        super().__init__()
        self.sockpath = path
    def make_connection(self, host):
        return Conn(self.sockpath)

proxy = xmlrpc.client.ServerProxy('http://localhost/RPC2', transport=Trans(sock), allow_none=True)
proxy.supervisor.reloadConfig()
try:
    proxy.supervisor.addProcessGroup('wb-keepalive')
except Exception:
    pass
try:
    proxy.supervisor.stopProcess('wb-keepalive', True)
except Exception:
    pass
proxy.supervisor.startProcess('wb-keepalive', False)
print('supervisor=started')
PY
  then RPC_OK=1; fi
fi
sleep 1
PID=$(cat "$OPS/.keepalive.pid" 2>/dev/null || true)
if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then
  if [ -f "$OPS/.keepalive.pid" ]; then OLD=$(cat "$OPS/.keepalive.pid" 2>/dev/null || true); [ -n "$OLD" ] && kill "$OLD" 2>/dev/null || true; rm -f "$OPS/.keepalive.pid"; fi
  sh "$OPS/boot.sh" >/dev/null 2>&1 || true
  sleep 1
fi
PID=$(cat "$OPS/.keepalive.pid" 2>/dev/null || true)
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then echo "selfping=running pid=$PID rpc=$RPC_OK"; else echo "selfping=not-running rpc=$RPC_OK"; fi
tail -n 2 "$OPS/keepalive.log" 2>/dev/null || true`)
    const result = await buildGateway(access).exec(lines.join('\n'), { cwd: '/', timeoutMs: 120000 })
    return renderExec(result)
  }

  const wbKeepalive = tool({
    name: 'wb_keepalive',
    kind: 'other',
    title: args => `WorkBuddy 沙箱保活：${args.action}`,
    timeoutMs: 180000,
    description:
      'Inspect and extend the life of a WorkBuddy cloud sandbox (target/id, or the bound one). `status` reports the sliding 72h access-point expiry '
      + '(expireAt) and timer state for every conversation this plugin knows; `ping` touches the sandboxes once (a console '
      + '`.../session` refresh plus a depth-1 envd ListDir — no cloud credits, no conversation record); `on`/`off` run that '
      + 'ping on a background timer (observed idle teardown: ~12-15 minutes with no activity, files survive but processes die). '
      + '`deploy` is the one-click in-sandbox self-ping keepalive: it installs /workspace/keepalive/{keepalive.sh,boot.sh}, '
      + 'a supervisord unit and a profile.d fallback hook inside the sandbox, starts the loop (every 60s: local envd ListDir '
      + '+ local ACP + public health probes, so the platform sees activity without console calls), and by default also turns '
      + 'on the external timer as double insurance (external:false to skip). '
      + 'Use `probe` to read the sandbox `/proc/uptime` and heartbeat log: an uptime reset means the VM was rebuilt, '
      + 'a gap with continued uptime means it was paused.',
    properties: {
      action: { ...STRING, enum: ['status', 'ping', 'on', 'off', 'probe', 'deploy'], description: 'Operation.' },
      intervalSec: { ...INTEGER, description: 'For on/deploy: external ping interval seconds, default 300, range 30–600 (the observed idle teardown hits at ~12-15min, so stay well below).' },
      id: { ...STRING, description: 'A conversation id for any action; defaults to the conversation bound to this DSH session (status/ping default to every known sandbox).' },
      target: { ...STRING, description: 'Alias of id, for consistency with the other wb_* tools.' },
      lines: { ...INTEGER, description: 'For probe: how many heartbeat lines to return, default 6.' },
      external: { ...BOOLEAN, description: 'For deploy: also enable the external ping timer (default true); false = sandbox self-ping only.' },
    },
    required: ['action'],
    run: async (args, exec) => {
      if (args.target && args.id && String(args.target) !== String(args.id)) {
        throw new WorkBuddyError('target 和 id 只能给一个，且不能指向不同会话')
      }
      const requestedId = args.target ? String(args.target) : args.id ? String(args.id) : ''
      if (args.action === 'status') {
        const ids = requestedId ? [requestedId] : [...new Set([...bindings.values(), ...console_.sessions.map(item => item.id)])]
        if (ids.length === 0) return '还没有已知沙箱。wb_use target=new 建一条。'
        const rows = [['会话', '接入点到期 / 状态 / 保活']]
        for (const id of ids) {
          // 走刷新：缓存的接入点记录里可能还没有 expireAt / sessionStatus 字段。
          const access = await console_.refreshSession(id).catch(() => console_.session(id))
          const timer = keepaliveTimers.get(id)
          rows.push([id, `${expireLabel(access)}${access?.sessionStatus ? `｜${access.sessionStatus}` : ''}｜${timer ? `开（${timer.intervalSec}s）` : '关'}`])
        }
        return table(rows)
      }
      if (args.action === 'ping') {
        const ids = requestedId ? [requestedId] : [...new Set([...bindings.values(), ...console_.sessions.map(item => item.id)])]
        if (ids.length === 0) return '没有可敲的会话。'
        const lines = []
        for (const id of ids) {
          const result = await touchConversation(id, 'manual')
          lines.push(result.ok
            ? `${id}  已敲活${result.rebuilt ? '（接入点已重建：沙箱被回收过）' : ''}｜${result.note.lastMs ?? '-'}ms｜到期 ${expireLabel(result.access)}`
            : `${id}  失败：${clip(String(result.error?.message ?? result.error), 200)}`)
        }
        await saveState().catch(() => {})
        return lines.join('\n')
      }
      const conversation = requestedId || boundConversation(exec.agent)
      if (args.action === 'deploy') {
        const access = await console_.refreshSession(conversation)
        const install = await deploySelfPing(conversation, access)
        const lines = [
          `已向沙箱 ${conversation} 部署自 Ping 保活（每 60s 本地 envd ListDir + ACP + 公网探活），以下是安装/启动输出：`,
          clip(install, 1500),
        ]
        if (args.external !== false) {
          const interval = startKeepalive(conversation, args.intervalSec)
          const first = await touchConversation(conversation, 'deploy')
          lines.push(first.ok
            ? `同时开启外部保活定时器：每 ${interval}s 敲一次（双保险）。`
            : `外部保活定时器已开（每 ${interval}s），但首次心跳失败：${clip(String(first.error?.message ?? first.error), 200)}`)
        } else {
          lines.push('未开启外部保活定时器（external=false）。')
        }
        await saveState().catch(() => {})
        return lines.join('\n')
      }
      if (args.action === 'probe') {
        const access = await console_.refreshSession(conversation)
        const gateway = buildGateway(access)
        const lines = Math.max(1, Math.min(args.lines ?? 6, 200))
        const result = await gateway.exec(
          'cut -d" " -f1 /proc/uptime; echo N=$(date -u +%s); '
          + `tail -n ${lines} /workspace/.probe/hb.log 2>/dev/null; `
          + 'ls -d /workspace/.probe 2>/dev/null',
          { cwd: '/', timeoutMs: 30000 },
        )
        return `会话 ${conversation}\n到期 ${expireLabel(access)}｜状态 ${access.sessionStatus ?? '-'}｜网关 ${console_.dataEndpoint(access) ?? '-'}\n${renderExec(result, settings.maxOutputChars)}`
      }
      if (args.action === 'off') {
        stopKeepalive(conversation)
        await saveState().catch(() => {})
        return `已停止 ${conversation} 的保活定时器。沙箱将按 WorkBuddy 自己的空闲策略回收；重要产物请先 wb_sync direction=down。`
      }
      const interval = startKeepalive(conversation, args.intervalSec)
      const first = await touchConversation(conversation, 'manual')
      await saveState().catch(() => {})
      return first.ok
        ? `保活已开：每 ${interval}s 敲一次 ${conversation}（envd ListDir，不计费、不写会话记录）。当前到期 ${expireLabel(first.access)}。`
        : `保活定时器已开（每 ${interval}s），但首次心跳失败：${clip(String(first.error?.message ?? first.error), 200)}`
    },
  })

  // ---- registrations -------------------------------------------------------------

  const disposers = []
  disposers.push(ctx.tools.register(wbAuth))
  disposers.push(ctx.tools.register(wbSessions))
  disposers.push(ctx.tools.register(wbUse))
  // 默认登录后即可见，调用时用 target=<会话 id> 指定；requireBinding=true 退回“先绑定才显示工具”的旧行为。
  const visibility = settings.requireBinding === true
    ? { when: ({ agent }) => agent !== undefined && bindings.has(agent.session.id) }
    : { when: () => hasLogin() }
  for (const definition of [wbExec, wbLs, wbRead, wbWrite, wbEdit, wbSync, wbChat]) {
    disposers.push(ctx.tools.register(definition, visibility))
  }
  // 保活面板与心跳对已绑/未绑都可用：它只操作本插件已知的会话，不猜身份。
  disposers.push(ctx.tools.register(wbKeepalive))
  if (settings.sandboxPrompt !== false) {
    disposers.push(ctx.systemPrompt.context({
      name: 'workbuddy:cloud',
      order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 5,
      interpolate: false,
      text: context => {
        const agent = context.agent
        const conversation = agent === undefined ? undefined : bindings.get(agent.session.id)
        if (!conversation) return ''
        const access = console_.session(conversation)
        const publicTemplate = publicPortTemplate(conversation, access)
        return '本会话绑定了 WorkBuddy 云端沙箱：会话 ' + conversation + '，默认 cwd ' + (access?.cwd ?? '/workspace') + '。'
          + '它不是本机工作区：云端文件/命令走 wb_exec / wb_ls / wb_read / wb_write / wb_edit / wb_sync / wb_chat；本地 read / write / bash 只作用于本机。'
          + '每次调用可用 target=<会话 id> 指定另一台沙箱；不填就用这里的默认值。'
          + (publicTemplate ? `公网端口入口模板：${publicTemplate}；具体端口取决于沙箱内服务监听。` : '')
          + '沙箱容器可能被空闲回收，但 /workspace 数据卷通常保留；需要延长存活或查到期用 wb_keepalive，重要产物用 wb_sync direction=down 落本机。'
      },
    }))
  }
  disposers.push(ctx.commands.register({
    name: 'workbuddy',
    description: '绑定 WorkBuddy 云端会话与沙箱：status / check / refresh / cookie / ua / ls / use / new / unbind / clear',
    input: { kind: 'text', hint: 'status | check | refresh | cookie <Cookie 头> | ua <UA> | ls | use <id|new|标题> | new | unbind | clear' },
    async handler({ agent, rawInput }) {
      const [sub = 'status', ...rest] = String(rawInput ?? '').trim().split(/\s+/)
      const arg = rest.join(' ')
      const call = async (definition, args) => {
        const value = await definition.execute(args, { agent, signal: new AbortController().signal })
        return value?.text ?? ''
      }
      switch (sub) {
        case 'status': return { kind: 'success', text: await call(wbAuth, { action: 'status' }) }
        case 'check': return { kind: 'success', text: await call(wbAuth, { action: 'check' }) }
        case 'refresh': return { kind: 'success', text: await call(wbAuth, { action: 'refresh' }) }
        case 'cookie': return arg ? { kind: 'success', text: await call(wbAuth, { action: 'cookie', cookie: arg }) } : { kind: 'error', text: '用法：/workbuddy cookie <Cookie 头>' }
        case 'ua': return arg ? { kind: 'success', text: await call(wbAuth, { action: 'ua', userAgent: arg }) } : { kind: 'error', text: '用法：/workbuddy ua <User-Agent>' }
        case 'ls': return { kind: 'success', text: await call(wbSessions, { action: 'list', size: 20 }) }
        case 'use': return arg ? { kind: 'success', text: await bind(agent, arg) } : { kind: 'error', text: '用法：/workbuddy use <id|new|标题>' }
        case 'new': return { kind: 'success', text: await bind(agent, 'new') }
        case 'unbind': return { kind: 'success', text: await bind(agent, '') }
        case 'clear': return { kind: 'success', text: await call(wbAuth, { action: 'clear' }) }
        default: return { kind: 'error', text: `未知子命令 ${sub}。可用：status / check / refresh / cookie / ua / ls / use / new / unbind / clear` }
      }
    },
  }))

  await loadState().catch(error => ctx.logger?.warn?.(`workbuddy: 载入凭据记录失败：${error?.message ?? error}`))
  await tokenStore.ensure()
  const authTimer = setInterval(() => { void tokenStore.ensure() }, 60 * 60 * 1000)
  authTimer.unref?.()
  ctx.logger.info(`workbuddy: 已挂载（站点 ${console_.baseUrl}，cookie ${Object.keys(console_.cookies).length ? '已设置' : '未设置'}，绑定 ${bindings.size} 个会话，令牌自动续期已启用）`)

  ctx.effect(() => () => {
    clearInterval(authTimer)
    for (const conversation of [...keepaliveTimers.keys()]) stopKeepalive(conversation)
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // already gone
      }
    }
  })
  ctx.on('credentials/record-updated', key => {
    if (key === RECORD) void loadState().catch(() => {})
  })
}
