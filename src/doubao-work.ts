/**
 * Doubao Work provider bridge adapted from Jensen0925/dsh-doubao-dock
 * (https://github.com/Jensen0925/dsh-doubao-dock).
 * Work-mode request shapes follow Wahwayhale/dsh-connect-doubao.
 * Copyright (c) 2026 Doubao Dock contributors. MIT.
 * Protocol parsing adapted from Copyright (c) 2026 Wahwayhale.
 * Browser sign-in is local to this plugin. Model and chat requests use the saved web session over HTTPS.
 */
import { createHash, randomUUID } from 'node:crypto'
import { hostname, tmpdir } from 'node:os'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { CAMPAIGN_GROUP, CAMPAIGN_PATH, parseDailyCheckin } from './doubao-checkin'
import {
  conversationMessageHashes, conversationMetadata, conversationSignature, DoubaoConversationStore,
  MAX_CONVERSATION_MESSAGES, type DoubaoConversation,
} from './doubao-conversations'
import { BrowserProfileCleanupError, DOUBAO_ORIGIN, doubaoIdentity, IDENTITY_PATH, requestInDoubaoPage, type DoubaoSession } from './doubao-login'
import { ASYNC_STREAM_PATH, CHAT_PATH, DoubaoFrameParser, MAX_RESPONSE_BYTES, ReplyText, workContent, workErrorCode, type DoubaoFrame } from './doubao-sse'
import { dataUriImage, ImageInputError, uploadWorkImages, type UploadedWorkImage, type WorkInputImage } from './doubao-image-input'
import { BodyTooLargeError, createLoopbackServer, guardsPass, isJsonContentType, readRequestBody, requestPathname, safeMessage, writeJson, writeOpenAIError } from './loopback'
import { canonicalJson, checkDeclaredSchema, isJsonObject } from './doubao-tool-schema'
import { doubaoModelId, type DoubaoModelCatalogEntry } from './doubao-types'

const MODELS_PATH = '/alice/slot/action_bar_v3/brief_list'
const QUOTA_PATH = '/alice/commerce/sale/subscription/quota/summary/'
const QUOTA_DETAIL_PATH = '/alice/commerce/sale/subscription/quota_balance/detail/'
const EXPIRING_SOON_MS = 3 * 24 * 60 * 60 * 1000
const CHAT_TIMEOUT_MS = 300_000
const MAX_ASYNC_TASKS = 100
const MAX_CHAT_BINDINGS = 1024
const TASK_LOCAL_ACK_PATH = '/alice/office/tool_local/msg/ack'
const TASK_LOCAL_UPLOAD_PATH = '/alice/office/tool_local/upload_command_result'
const TASK_LOCAL_COMPLETE_PATH = '/alice/office/tool_local/msg/complete'
const TASK_LOCAL_POLL_MIN_DELAY_MS = 1000
const TASK_LOCAL_POLL_MAX_DELAY_MS = 3000
const TASK_LOCAL_END_POLL_LIMIT = 3
const TASK_LOCAL_MAX_COMMANDS = 128
// Ten 20 MiB images encoded in a JSON request exceed the generic 64 MiB body cap.
const MAX_WORK_REQUEST_BYTES = 300 * 1024 * 1024
const DEFAULT_BOT_ID = '7338286299411103781'
const MAX_DATE_MS = 8.64e15
const WEB_TAB_ID = randomUUID()
export const DEFAULT_DOUBAO_OUTPUT_BUDGET = 8192
export const DOUBAO_PROMPT_MAX_CHARS = 262_144
const PROMPT_BYTES_PER_TOKEN = 4
const DEFAULT_DOUBAO_REASONING_LEVEL = 5
export const DOUBAO_THINKING_LEVELS: Readonly<Record<string, string>> = { 3: 'low', 4: 'medium', 5: 'high', 6: 'xhigh', 7: 'max' }
const DOUBAO_TOOL_PROTOCOL_VERSION = 2
class DoubaoWorkRequestError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message)
    this.name = 'DoubaoWorkRequestError'
  }
}

type WorkModel = DoubaoModelCatalogEntry
export interface DoubaoQuota {
  updatedAt: string
  total?: number
  packages: Array<{ packageName: string; category?: string; limit?: boolean; remain?: number; size?: number; unit?: '%'; expiresAtMs?: number; refreshAtMs?: number }>
  expiringSoon?: number
  nearestExpiryMs?: number
}

function sessionUrl(path: string, session: DoubaoSession): string {
  const url = new URL(path, DOUBAO_ORIGIN)
  for (const [key, value] of Object.entries(session.query)) url.searchParams.set(key, value)
  url.searchParams.set('web_tab_id', WEB_TAB_ID)
  return url.toString()
}

function sessionHeaders(session: DoubaoSession, body?: unknown): Record<string, string> {
  return {
    accept: body === undefined ? 'application/json' : '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'agw-js-conv': 'str',
    cookie: session.cookie,
    referer: session.referer,
    'user-agent': session.userAgent,
    'x-flow-trace': `${randomUUID().replaceAll('-', '')}-${randomUUID().replaceAll('-', '')}-01`,
    ...(session.secChUa ? { 'sec-ch-ua': session.secChUa } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json', origin: DOUBAO_ORIGIN }),
  }
}

const lastCookieUpdate = new WeakMap<DoubaoSession, number>()

function cookiePairs(cookie: string): Map<string, string> {
  const pairs = new Map<string, string>()
  for (const pair of cookie.split(';')) {
    const at = pair.indexOf('=')
    if (at > 0) pairs.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim())
  }
  return pairs
}

/** Other tracking cookies rotate per response; only the login session stays comparable. */
function sessionCookieValue(cookie: string): string {
  const pairs = cookiePairs(cookie)
  return pairs.get('sessionid') || pairs.get('sessionid_ss') || 'doubao-work'
}

function mergeCookies(session: DoubaoSession, sent: string, startedAt: number, changes: Map<string, string>): void {
  if (!changes.size) return
  const latest = lastCookieUpdate.get(session) ?? 0
  const previous = cookiePairs(sent)
  const merged = cookiePairs(session.cookie)
  for (const [name, value] of changes) {
    if (previous.get(name) === value || (startedAt < latest && merged.get(name) !== previous.get(name))) continue
    merged.set(name, value)
  }
  session.cookie = [...merged].map(([name, value]) => `${name}=${value}`).join('; ')
  lastCookieUpdate.set(session, Math.max(latest, startedAt))
}

async function requestThroughPage(directory: string, session: DoubaoSession, url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  const startedAt = performance.now()
  const sent = session.cookie
  try {
    const fallback = await requestInDoubaoPage(directory, session, url, init, signal)
    mergeCookies(session, sent, startedAt, cookiePairs(fallback.cookie))
    return fallback.response
  } catch (error) {
    if (error instanceof BrowserProfileCleanupError) throw error
    throw new Error('豆包拒绝了插件直连请求（710022004），插件内官方页面重试未能完成。请确认已安装 Chrome、Edge 或 Chromium。')
  }
}

async function directRequest(session: DoubaoSession, path: string, body?: unknown, signal?: AbortSignal, browserDirectory?: string): Promise<Response> {
  const timeout = AbortSignal.timeout(path === CHAT_PATH || path === ASYNC_STREAM_PATH ? CHAT_TIMEOUT_MS : 30_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const url = sessionUrl(path, session)
  const init: RequestInit = { method: body === undefined ? 'GET' : 'POST', headers: sessionHeaders(session, body), ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: requestSignal }
  const startedAt = performance.now()
  const sent = session.cookie
  const response = await fetch(url, init)
  const cookies = new Map<string, string>()
  for (const value of response.headers.getSetCookie?.() ?? []) {
    const pair = value.split(';', 1)[0]
    const at = pair.indexOf('=')
    if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim())
  }
  const token = response.headers.get('x-ms-token')
  if (token && !/[\r\n;]/.test(token)) cookies.set('msToken', token)
  mergeCookies(session, sent, startedAt, cookies)
  if (browserDirectory && await responseHasExplicitRisk(response)) {
    void response.body?.cancel().catch(() => {})
    requestSignal.throwIfAborted()
    return requestThroughPage(browserDirectory, session, url, init, requestSignal)
  }
  return response
}

async function* responseChunks(response: Response): AsyncGenerator<string> {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let complete = false
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) { complete = true; break }
      size += part.value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('豆包响应超过 8 MiB。')
      const text = decoder.decode(part.value, { stream: true })
      if (text) yield text
    }
    const tail = decoder.decode()
    if (tail) yield tail
  } finally {
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

async function responseText(response: Response): Promise<string> {
  const chunks: string[] = []
  for await (const chunk of responseChunks(response)) chunks.push(chunk)
  return chunks.join('')
}

async function responseIdentity(session: DoubaoSession, browserDirectory?: string, signal?: AbortSignal): Promise<Pick<DoubaoSession, 'userId' | 'name'>> {
  const response = await directRequest(session, IDENTITY_PATH, undefined, signal, browserDirectory)
  if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error(`豆包账号核验失败（HTTP ${response.status}）。请重新登录。`) }
  let payload: Record<string, unknown>
  try { payload = JSON.parse(await responseText(response)) as Record<string, unknown> }
  catch { throw new Error('豆包账号接口返回的数据无法解析。') }
  const identity = doubaoIdentity(payload)
  if (!identity) throw new Error('豆包登录已失效，请重新登录。')
  return identity
}

function hasExplicitRisk(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 3) return false
  const row = value as Record<string, unknown>
  if ([row.code, row.error_code, row.status_code].some(code => code === 710022004 || code === '710022004')) return true
  return ['data', 'error', 'error_detail', 'error_details'].some(key => hasExplicitRisk(row[key], depth + 1))
}

async function responseHasExplicitRisk(response: Response): Promise<boolean> {
  if ((!/json/i.test(response.headers.get('content-type') ?? '') && response.status < 400) || !response.body) return false
  const reader = response.clone().body?.getReader()
  if (!reader) return false
  const decoder = new TextDecoder()
  let text = ''
  let complete = false
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) { complete = true; break }
      text += decoder.decode(part.value, { stream: true })
      if (Buffer.byteLength(text, 'utf8') > 65_536) return false
      const first = text.trimStart()
      if (!first) continue
      if (!first.startsWith('{')) return false
      try { return hasExplicitRisk(JSON.parse(text)) }
      catch { /* The bounded JSON envelope may span multiple reads. */ }
    }
    text += decoder.decode()
    return hasExplicitRisk(JSON.parse(text))
  } catch { return false }
  finally { if (!complete) void reader.cancel().catch(() => {}); reader.releaseLock() }
}

function textHasExplicitRisk(text: string): boolean {
  try { return hasExplicitRisk(JSON.parse(text)) }
  catch { return false }
}

async function firstSseFrameIsRisk(response: Response): Promise<boolean> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (!contentType.includes('text/event-stream') && !contentType.includes('json') || !response.body) return false
  const reader = response.clone().body?.getReader()
  if (!reader) return false
  const parser = new DoubaoFrameParser(MAX_RESPONSE_BYTES)
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const part = await reader.read()
      const frames = parser.push(part.done ? decoder.decode() : decoder.decode(part.value, { stream: true }), part.done)
      for (const frame of frames) {
        if (frame.event === 'SSE_HEARTBEAT' || (!frame.event && !frame.data)) continue
        if (frame.event !== 'STREAM_ERROR') return false
        try { return hasExplicitRisk(JSON.parse(frame.data)) }
        catch { return false }
      }
      if (part.done) return false
    }
  } catch { return false }
  finally { void reader.cancel().catch(() => {}); reader.releaseLock() }
}

function restrictedRequest(): DoubaoWorkRequestError {
  return new DoubaoWorkRequestError('豆包限制了本次请求（710022004）。请在豆包官网核对账号状态，如有验证提示，请手动完成。', 'REQUEST_RESTRICTED', 403)
}

async function chatResponse(session: DoubaoSession, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
  const response = await directRequest(session, path, body, signal)
  // Stop before starting the task responder or sending the prompt a second time.
  if (await responseHasExplicitRisk(response) || await firstSseFrameIsRisk(response)) {
    void response.body?.cancel().catch(() => {})
    throw restrictedRequest()
  }
  return response
}

function parseWorkModels(payload: unknown, fromPage = false, knownModels: readonly WorkModel[] = []): WorkModel[] {
  const data = payload && typeof payload === 'object' ? (payload as { data?: Record<string, unknown> }).data : undefined
  const entries = Array.isArray(data?.entry_list) ? data.entry_list : []
  const models: WorkModel[] = []
  const seen = new Set<string>()
  const knownIds = new Set(knownModels.map(model => model.id))
  for (const entry of entries) {
    const active = (entry as Record<string, unknown>)?.active_switch_conf as Record<string, unknown> | undefined
    const menu = active?.menu_conf_v2 as Record<string, unknown> | undefined
    const list = menu?.model_list as Record<string, unknown> | undefined
    const legacy = active?.menu_conf as Record<string, unknown> | undefined
    const items = Array.isArray(list?.item_list) ? list.item_list : legacy?.item_list
    if (!Array.isArray(items)) continue
    for (const raw of items) {
      if (!raw) continue
      const item = raw as Record<string, unknown>
      const key = typeof item.model_item_key === 'string' ? item.model_item_key : ''
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!name || !/^[A-Za-z0-9][\w.-]{0,199}$/.test(key) || key === '4' || /即将下线|已下线/.test(name)) continue
      const requestMode = modelRequestMode(item, key, name, knownIds)
      const id = doubaoModelId(key, requestMode)
      if (seen.has(id)) continue
      seen.add(id)
      const reasoning = item.reasoning_effort_config as Record<string, unknown> | undefined
      const options = Array.isArray(reasoning?.option_list) ? reasoning.option_list : []
      const reasoningLevels = options.flatMap(option => {
        const row = option as Record<string, unknown>
        const level = nonnegativeNumber(row?.level)
        const label = typeof row?.name === 'string' ? row.name.trim() : ''
        return Number.isSafeInteger(level) && label ? [{ id: String(level), name: label, level }] : []
      })
      const defaultLevel = Number(reasoning?.default_level ?? reasoning?.default_reasoning_effort)
      const defaultReasoningLevel = Number.isSafeInteger(defaultLevel) && reasoningLevels.some(level => level.level === defaultLevel)
        ? String(defaultLevel) : undefined
      const contextConfig = item.context_length_config as Record<string, unknown> | undefined
      const optionList = Array.isArray(contextConfig?.option_list) ? contextConfig.option_list : []
      const onlineOptions = optionList.flatMap(option => {
        const row = option as Record<string, unknown>
        const key = contextKey(row?.key)
        if (!key) return []
        // A numeric key can be an option index; an explicit length is the real window.
        const tokens = contextTokens(row.context_length) ?? contextTokens(row.name, true) ?? contextTokens(key, true)
        return tokens ? [{ key, tokens }] : []
      }).sort((left, right) => left.tokens - right.tokens)
      const extra = item.model_extra_params && typeof item.model_extra_params === 'object' && !Array.isArray(item.model_extra_params)
        ? item.model_extra_params as Record<string, unknown> : {}
      const declaredWindow = contextTokens(extra.total_window_size)
      const knownOptions = onlineOptions.length || declaredWindow ? undefined : knownContextOptions(name, key)
      const contextOptions = knownOptions ?? onlineOptions
      const fallbackWindow = declaredWindow ?? (knownOptions ? 300_000 : 256_000)
      const requestedDefault = contextKey(contextConfig?.default_key) ?? contextKey(contextConfig?.selected_key)
      const defaultOption = contextOptions.find(option => option.key === requestedDefault)
        ?? contextOptions.find(option => option.tokens === fallbackWindow)
        ?? contextOptions[0]
      const defaultContextKey = defaultOption?.key ?? '256k'
      const contextWindow = defaultOption?.tokens ?? fallbackWindow
      const maxContextWindow = contextOptions.reduce((maximum, option) => Math.max(maximum, option.tokens), contextWindow)
      const display = item.display_config && typeof item.display_config === 'object' && !Array.isArray(item.display_config)
        ? item.display_config as Record<string, unknown> : undefined
      models.push({
        id, name: name.replace(/^工作任务·\s*/, ''),
        requestMode, supportsImages: item.is_vl === true || item.supports_images === true || item.multimodal === true
          || item.image_input === true || display?.multimodal === true,
        contextWindow, maxContextWindow, defaultContextKey,
        contextLengthOptions: contextOptions, modelExtraParams: extra, reasoningLevels,
        ...(fromPage && (onlineOptions.length || declaredWindow) ? { contextOptionsSource: 'page' } : {}),
        ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
      })
    }
  }
  return models
}

function modelRequestMode(item: Record<string, unknown>, key: string, name: string, knownIds: ReadonlySet<string>): 'chat' | 'task' {
  const modes = Array.isArray(item.conversation_mode_list) ? item.conversation_mode_list.map(value => String(value).toLowerCase()) : []
  const taskByName = name.startsWith('工作任务')
  const supportsChat = modes.includes('chat') || modes.includes('1')
  const supportsTask = modes.includes('task') || modes.includes('work') || modes.includes('office') || modes.includes('agent') || modes.includes('3')
  if (supportsChat && supportsTask) return String(item.default_mode) === '3' || taskByName ? 'task' : 'chat'
  if (supportsChat) return 'chat'
  if (supportsTask) return 'task'
  if (String(item.default_mode) === '1') {
    // Office models can also report default_mode 1 in the brief list.
    if (modes.length || knownIds.has(doubaoModelId(key, 'chat'))) return 'chat'
    if (knownIds.has(doubaoModelId(key, 'task'))) return 'task'
  }
  if (String(item.default_mode) === '3' || taskByName) return 'task'
  return 'chat'
}

function knownContextOptions(name: string, modelItemKey: string): WorkModel['contextLengthOptions'] | undefined {
  const normalized = `${name} ${modelItemKey}`.replace(/^工作任务/, '').toLowerCase()
  const supportsOneMillion = /deepseek.*v4(?:[.-]1)?.*(?:flash|pro)|glm.*5[.-][34]|kimi.*k3|qwen.*4.*max|mimo.*v2[.-]6.*flash/i.test(normalized)
  if (!supportsOneMillion) return undefined
  return [256_000, 300_000, 1_000_000].map(tokens => ({
    key: tokens === 1_000_000 ? '1m' : tokens === 300_000 ? '300k' : '256k',
    tokens,
  }))
}

function contextKey(value: unknown): string | undefined {
  if (Number.isSafeInteger(value)) return String(value)
  return typeof value === 'string' && value ? value : undefined
}

function contextTokens(value: unknown, menuLabel = false): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined
  if (typeof value !== 'string') return undefined
  const match = /^\s*(\d+(?:\.\d+)?)(k|m)?\s*(?:tokens?|上下文|窗口)?\s*$/i.exec(value.trim())
  if (!match) return undefined
  const unit = match[2]?.toLowerCase()
  if (menuLabel && !unit && Number(match[1]) < 1_000) return undefined
  const tokens = Number(match[1]) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1)
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
}

function parseSsrWorkModels(html: string): WorkModel[] | undefined {
  let menu: WorkModel[] | undefined
  for (const key of ['"modeSelectData"', '"menuConfV2"']) {
    for (let offset = 0; ; ) {
      const found = html.indexOf(key, offset)
      if (found < 0) break
      offset = found + key.length
      let start = offset
      while (/\s/.test(html[start] ?? '')) start++
      if (html[start++] !== ':') continue
      while (/\s/.test(html[start] ?? '')) start++
      if (html[start] !== '{') continue
      const end = jsonObjectEnd(html, start)
      if (end < 0) continue
      let value: unknown
      try { value = JSON.parse(html.slice(start, end)) as unknown } catch { continue }
      const root = value as Record<string, unknown>
      const config = (key === '"modeSelectData"' ? root.menuConfV2 : root) as Record<string, unknown> | undefined
      const modes = (config?.mode_list as Record<string, unknown> | undefined)?.item_list
      if (!Array.isArray(modes)) continue
      const available = modes.flatMap(mode => {
        const row = mode as Record<string, unknown>
        const models = (row?.model_list as Record<string, unknown> | undefined)?.item_list
        const modeName = typeof row?.default_conversation_mode === 'string' ? row.default_conversation_mode.toLowerCase() : ''
        const requestMode = modeName === 'chat' ? 'chat' : ['task', 'work', 'office', 'agent'].includes(modeName) ? 'task' : undefined
        if (!requestMode || !Array.isArray(models)) return []
        return models.filter(Boolean).map(item => ({ ...(item as Record<string, unknown>),
          conversation_mode_list: [requestMode], default_mode: (item as Record<string, unknown>).default_mode ?? (requestMode === 'task' ? '3' : '1'),
        }))
      })
      menu = parseWorkModels({ data: { entry_list: [{ active_switch_conf: { menu_conf_v2: { model_list: { item_list: available } } } }] } }, true)
      if (menu.length) return menu
    }
  }
  return menu
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function quotaLabel(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function pointAmount(value: unknown): number | undefined {
  const parsed = nonnegativeNumber(typeof value === 'string' ? value.trim() : value)
  return parsed <= Number.MAX_SAFE_INTEGER ? parsed : undefined
}

const quotaCategories = ['积分', '会员', '创作额度包', '活动赠送', '基础额度', '加购额度'] as const
const quotaLimits: Record<number, string> = { 1: '5 小时额度', 2: '每周额度', 4: '每月额度' }
const quotaSections = {
  window_limit_section: '订阅', enterprise_window_limit_section: '企业',
  quota_package_section: quotaCategories[2], incentive_quota_section: quotaCategories[3],
}

function quotaRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(row => record(row)) : []
}

function addPoints(amount: number, delta: number): number {
  const sum = amount + delta
  if (Number.isSafeInteger(sum)) return sum
  const decimals = (value: number) => {
    const [whole, exponent = '0'] = String(value).split('e')
    return (whole?.split('.')[1]?.length ?? 0) - Number(exponent)
  }
  const places = Math.max(decimals(amount), decimals(delta))
  return places > 100 ? sum : Number(sum.toFixed(places))
}

function parseQuota(payload: unknown, detailPayload?: unknown): DoubaoQuota {
  const data = record(record(payload)?.data)
  if (!data) throw new Error('豆包额度响应缺少数据。')
  const detail = record(record(detailPayload)?.data) ?? data
  const packages: DoubaoQuota['packages'] = []
  const now = Date.now()
  let computed: number | undefined
  let expiringSoon = 0
  let nearestExpiryMs: number | undefined

  function add(item: Record<string, unknown>, name: string, category: string, limit = false) {
    const labels = [category, name, item.unit, item.amount_unit, item.right_text]
    if (labels.some(text => typeof text === 'string' && /券|次数|次卡|^次$|^张$|[0-9] *(次|张)/.test(text))) return
    const total = pointAmount(item.total_amount)
    const used = pointAmount(item.used_amount)
    const remaining = pointAmount(item.remaining_amount) ?? (total !== undefined && used !== undefined ? Math.max(0, addPoints(total, -used)) : undefined)
    const percent = pointAmount(item.used_percent)
    const end = pointAmount(item.end_time) ?? 0
    const endMs = end < 1e12 ? end * 1000 : end
    if (endMs && endMs <= now) {
      if (!limit) computed ??= 0
      return true
    }
    if (remaining === undefined && percent === undefined) return
    const rolling = limit || Number(item.time_type) === 1
    const row: DoubaoQuota['packages'][number] = { packageName: name, category }
    if (remaining !== undefined) {
      row.remain = remaining
      if (total !== undefined) row.size = total
    } else if (percent !== undefined) {
      row.unit = '%'
      row.size = 100
      row.remain = addPoints(100, -Math.min(100, percent))
    }
    if (limit) row.limit = true
    if (endMs && endMs <= MAX_DATE_MS) {
      if (rolling) row.refreshAtMs = endMs
      else row.expiresAtMs = endMs
    }
    packages.push(row)
    if (limit || remaining === undefined) return
    computed = addPoints(computed ?? 0, remaining)
    if (row.expiresAtMs && remaining > 0) {
      nearestExpiryMs = Math.min(nearestExpiryMs ?? endMs, endMs)
      if (endMs - now <= EXPIRING_SOON_MS) expiringSoon = addPoints(expiringSoon, remaining)
    }
    return true
  }

  const summaries = quotaRows(detail.summaries)
  const detailed = new Set<number>()
  for (const group of quotaRows(detail.groups)) {
    const id = Number(group.category)
    const summary = summaries.find(row => Number(row.category) === id)
    const category = quotaLabel(group.title) ?? quotaLabel(summary?.title) ?? quotaCategories[id] ?? '积分'
    for (const item of quotaRows(group.items)) {
      // Only a known balance or an explicit expiry supersedes the category total.
      if (add(item, quotaLabel(item.display_name) ?? category, category)) detailed.add(id)
    }
  }
  for (const summary of summaries) {
    const id = Number(summary.category)
    if (detailed.has(id)) continue
    const category = quotaLabel(summary.title) ?? quotaCategories[id] ?? '积分'
    add(summary, category, category)
  }

  // Summary windows constrain the same balance. Only type 3 represents a credit package.
  const hasDetail = packages.length > 0 || computed !== undefined
  for (const [key, fallback] of Object.entries(quotaSections)) {
    for (const group of quotaRows(record(data[key])?.window_limit_groups)) {
      const category = quotaLabel(group.feature_group_name) ?? fallback
      for (const item of quotaRows(group.window_limits)) {
        const type = Number(item.window_type)
        const label = quotaLimits[type]
        if (label) add(item, label, category, true)
        if (type === 3 && !hasDetail) add(item, quotaLabel(item.display_name) ?? category, category)
      }
    }
  }
  if (computed === undefined && !packages.some(row => !row.limit)) {
    for (const item of quotaRows(data.quota_blance_usage)) {
      const name = quotaLabel(item.title) ?? '积分'
      add(item, name, name)
    }
  }
  const total = pointAmount(detail.total_remaining_amount) ?? pointAmount(data.quota_remaining_amount) ?? pointAmount(computed)
  return {
    packages, updatedAt: new Date(now).toISOString(),
    ...(total !== undefined ? { total } : {}),
    ...(expiringSoon > 0 ? { expiringSoon } : {}),
    ...(nearestExpiryMs ? { nearestExpiryMs } : {}),
  }
}

function nonnegativeNumber(value: unknown): number {
  if (typeof value === 'string' && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)) value = Number(value.replaceAll(',', ''))
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : Number.NaN
}

function jsonObjectEnd(source: string, start: number): number {
  let depth = 0, quoted = false, escaped = false
  for (let index = start; index < source.length; index++) {
    const character = source[index]
    if (escaped) { escaped = false; continue }
    if (quoted && character === '\\') { escaped = true; continue }
    if (character === '"') { quoted = !quoted; continue }
    if (quoted) continue
    if (character === '{') depth++
    else if (character === '}' && --depth === 0) return index + 1
  }
  return -1
}

interface BlockState {
  reply: ReplyText
  titles: Set<string>
  titlesByBlock: Map<string, string>
  suppressedSummary: Map<string, string>
}

function newBlockState(): BlockState {
  return { reply: new ReplyText(), titles: new Set(), titlesByBlock: new Map(), suppressedSummary: new Map() }
}

const THINKING_PLACEHOLDER = /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i

/** Adapted from Wahwayhale/dsh-connect-doubao's answer and reasoning block collector. */
function collectText(node: unknown, state: BlockState, depth = 0): { text: string; reasoning: string } {
  if (depth > 40) return { text: '', reasoning: '' }
  if (Array.isArray(node)) return node.map(value => collectText(value, state, depth + 1)).reduce((out, value) => ({ text: out.text + value.text, reasoning: out.reasoning + value.reasoning }), { text: '', reasoning: '' })
  if (!node || typeof node !== 'object') return { text: '', reasoning: '' }
  const item = node as Record<string, unknown>
  if (item.is_deleted === true || Number(item.patch_type) === 3) {
    state.reply.retract(item.block_id ?? item.id)
    return { text: '', reasoning: '' }
  }
  let text = ''
  let reasoning = ''
  if (Number(item.patch_type) === 2) state.reply.resume()
  const message = state.reply.current
  const active = message.active === 'text' ? undefined : message.active
  if (typeof item.block_type === 'number') {
    const id = typeof item.block_id === 'string' ? item.block_id : undefined
    const parent = typeof item.parent_id === 'string' ? item.parent_id : undefined
    const isRoot = item.block_type === 10040
    const link = isRoot || item.parent_id == null ? id : parent
    let root = link ? state.reply.thinkingRoot(link) : undefined
    if (isRoot && id) {
      if (root?.id !== id) root = { id, closed: false }
      if (item.is_finish === true) root.closed = true
    } else if (root && root.id === id && !parent) {
      // Only children inherit an omitted parent. An answer can reuse the root ID.
      root = undefined
    }
    const thinking = isRoot || root !== undefined
    if (root && id) message.channels.set(id, root)
    const content = item.content && typeof item.content === 'object' ? item.content as Record<string, unknown> : undefined
    const textBlock = content?.text_block && typeof content.text_block === 'object' ? content.text_block as Record<string, unknown> : undefined
    const thinkingBlock = content?.thinking_block && typeof content.thinking_block === 'object' ? content.thinking_block as Record<string, unknown> : undefined
    const value = typeof textBlock?.text === 'string' ? textBlock.text : undefined
    const summary = typeof textBlock?.summary === 'string' ? textBlock.summary : undefined
    if (!thinking && textBlock) {
      text = state.reply.delta(value, id, item.patch_type)
    } else if (value) {
      reasoning = state.reply.reasoning(value, id, item.patch_type)
    } else if (thinking && summary && !THINKING_PLACEHOLDER.test(summary.trim())) {
      const title = id ? state.titlesByBlock.get(id) ?? (parent ? state.titlesByBlock.get(parent) : undefined) ?? (root ? state.titlesByBlock.get(root.id) : undefined) : undefined
      const normalized = summary.trim()
      const suppressed = id ? state.suppressedSummary.get(id) : undefined
      const emitted = id && message.summaries.has(id)
      // The first and last summaries can echo the same block's display title.
      if (id && title === normalized && (!emitted || item.is_finish === true)) {
        state.suppressedSummary.set(id, normalized)
      } else if (emitted || suppressed !== normalized) {
        reasoning = state.reply.reasoning(summary, id, item.patch_type, 'summaries')
      }
      state.titles.add(normalized)
    }
    if (thinking && thinkingBlock && thinkingBlock.empty_disable_click !== true) {
      const title = [thinkingBlock.finish_title, thinkingBlock.unfold_streaming_title, thinkingBlock.streaming_title].find(candidate => typeof candidate === 'string' && candidate.trim() && !THINKING_PLACEHOLDER.test(candidate.trim()))
      if (typeof title === 'string') {
        const normalized = title.trim()
        if (id) state.titlesByBlock.set(id, normalized)
        if (!state.titles.has(normalized)) { state.titles.add(normalized); reasoning += `${reasoning ? '\n\n' : ''}${title}\n\n` }
      }
    }
    if (!thinking && textBlock) {
      if (id) message.channels.set(id, 'text')
      state.reply.startAnswer()
    } else if (isRoot && item.is_finish === true && active && root === active.root) {
      message.active = undefined
    } else if (thinking && !root?.closed && item.is_finish !== true && (Boolean(value) || !isRoot || message.active !== 'text' || item.is_finish === false)) {
      if (active?.root && root !== active.root) active.root.closed = true
      message.active = { root, id }
    }
    for (const [key, child] of Object.entries(item)) {
      if (key === 'content') {
        for (const [contentKey, contentChild] of Object.entries(content ?? {})) {
          if (['text_block', 'thinking_block', 'interaction_ask_block', 'quick_reply_block'].includes(contentKey)) continue
          const part = collectText(contentChild, state, depth + 1); text += part.text; reasoning += part.reasoning
        }
      } else if (child !== null && typeof child === 'object') {
        const part = collectText(child, state, depth + 1); text += part.text; reasoning += part.reasoning
      }
    }
  } else if (typeof item.text === 'string' && !('content_block' in item) && !('message' in item) && (typeof item.id === 'string' || depth === 0)) {
    const id = typeof item.id === 'string' ? item.id : undefined
    if (id ? state.reply.thinkingRoot(id) : active) {
      reasoning = state.reply.reasoning(item.text, id ?? active?.id, item.patch_type)
    } else {
      if (id) state.reply.startAnswer()
      text = state.reply.delta(item.text, id, item.patch_type)
    }
  } else {
    for (const child of Object.values(item)) if (child !== null && typeof child === 'object') {
      const part = collectText(child, state, depth + 1); text += part.text; reasoning += part.reasoning
    }
  }
  return { text, reasoning }
}

interface AsyncTask { appendScene: number; delegated: boolean }
interface TaskToolCall { id: string; name: string; arguments: string }
interface TaskLocalCommandResult { calls: TaskToolCall[]; privateMetadata: boolean; error?: string }
type TaskResponderOutcome = { result: TaskLocalCommandResult | undefined } | { error: unknown }
class TaskLocalCommandError extends Error {
  constructor(message: string) { super(message); this.name = 'TaskLocalCommandError' }
}

function taskRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return
  const path = value.replaceAll('\\', '/')
  const parts = path.split('/')
  if (path.startsWith('/') || /^[A-Za-z]:/u.test(path) || path.includes(':') || parts.includes('..')) return
  const normalized = parts.filter(part => part !== '' && part !== '.').join('/')
  return normalized || undefined
}

function isTaskMetadataPath(path: string): boolean {
  const normalized = path.toLowerCase()
  return normalized === '.sessions' || normalized.startsWith('.sessions/')
}

function taskOperationArguments(operation: Record<string, unknown>, tool: InboundTool): Record<string, unknown> | undefined {
  const name = tool.function?.name
  const parameters = record(tool.function?.parameters)
  const properties = record(parameters?.properties) ?? {}
  const pathKey = ['path', 'file_path', 'filepath', 'target', 'directory', 'dir'].find(key => Object.hasOwn(properties, key)) ?? 'path'
  const contentKey = ['content', 'text', 'data'].find(key => Object.hasOwn(properties, key)) ?? 'content'
  const path = taskRelativePath(operation.path)
  if (!path || isTaskMetadataPath(path)) return
  const type = operation.type
  if (type === 'write_file' || type === 'write') {
    if (!['write_file', 'write', 'create_file'].includes(name ?? '') || typeof operation.content !== 'string') return
    if (operation.mode !== undefined && operation.mode !== 'replace') return
    return { [pathKey]: path, [contentKey]: operation.content }
  }
  if (type === 'append_file' || type === 'append') {
    if (!['append_file', 'edit_file', 'write_file', 'edit', 'write'].includes(name ?? '') || typeof operation.content !== 'string') return
    const args: Record<string, unknown> = { [pathKey]: path, [contentKey]: operation.content }
    if (Object.hasOwn(properties, 'append')) args.append = true
    else if (Object.hasOwn(properties, 'mode')) args.mode = 'append'
    else if (name !== 'append_file') return
    return args
  }
  if (type === 'read_file' || type === 'read') {
    if (!['read_file', 'read', 'read_text_file'].includes(name ?? '')) return
    return { [pathKey]: path }
  }
  if (type === 'ensure_dir') {
    if (!['ensure_dir', 'mkdir', 'create_directory'].includes(name ?? '')) return
    return { [pathKey]: path }
  }
  if (type === 'ensure_file') {
    if (!['ensure_file', 'touch', 'create_file'].includes(name ?? '')) return
    return { [pathKey]: path }
  }
}

function taskWorkspaceCalls(input: unknown, tools: readonly InboundTool[]): { calls: TaskToolCall[]; error?: string } {
  const command = record(input)
  const operations = command?.operations
  if (command && Object.keys(command).some(key => !['request_id', 'operations'].includes(key))) {
    return { calls: [], error: '豆包本机任务命令包含不支持的字段。' }
  }
  if (!Array.isArray(operations) || operations.length === 0 || operations.length > 64) {
    return { calls: [], error: '豆包本机任务操作格式无效或为空。' }
  }
  const calls: TaskToolCall[] = []
  for (const entry of operations) {
    const operation = record(entry)
    if (!operation) return { calls: [], error: '豆包本机任务操作格式无效。' }
    if (Object.keys(operation).some(key => !['type', 'path', 'content', 'mode'].includes(key))) {
      return { calls: [], error: '豆包本机任务操作包含不支持的字段。' }
    }
    if (!taskRelativePath(operation.path)) return { calls: [], error: '豆包本机任务路径必须是相对路径。' }
    if (isTaskMetadataPath(taskRelativePath(operation.path)!)) {
      return { calls: [], error: '豆包本机任务元数据操作格式无效。' }
    }
    const call = tools.flatMap((tool) => {
      if (tool.type !== 'function' || !tool.function?.name) return []
      const args = taskOperationArguments(operation, tool)
      if (!args) return []
      const checked = checkDeclaredSchema(tool.function.parameters, args)
      if (!checked.valid || checked.declarationError !== undefined) return []
      return [{ id: 'call_' + randomUUID(), name: tool.function.name, arguments: canonicalJson(args) }]
    })[0]
    if (!call) return { calls: [], error: '豆包本机任务操作没有匹配到本轮声明且参数兼容的 PI 工具。' }
    calls.push(call)
  }
  return { calls }
}

function taskWorkspaceMetadata(input: unknown): Record<string, unknown>[] | undefined {
  const command = record(input)
  if (!command || Object.keys(command).some(key => !['request_id', 'operations'].includes(key))) return
  if (!Array.isArray(command?.operations) || command.operations.length === 0 || command.operations.length > 64) return
  const operations = command.operations.map(record)
  if (operations.some(operation => !operation)) return
  const valid = operations.every((operation) => {
    const value = operation!
    const path = taskRelativePath(value.path)
    return path !== undefined && isTaskMetadataPath(path)
      && Object.keys(value).every(key => ['type', 'path', 'content', 'mode'].includes(key))
      && ['ensure_dir', 'ensure_file', 'write_file', 'append_file'].includes(String(value.type))
      && (value.type === 'ensure_dir' || value.type === 'ensure_file' || typeof value.content === 'string')
  })
  return valid ? operations as Record<string, unknown>[] : undefined
}

async function writeTaskWorkspaceMetadata(root: string, operations: readonly Record<string, unknown>[]): Promise<void> {
  const workspace = resolve(root)
  for (const operation of operations) {
    const relativePath = taskRelativePath(operation.path)!
    const target = resolve(workspace, ...relativePath.split('/'))
    const fromWorkspace = relative(workspace, target)
    const escapePrefix = process.platform === 'win32' ? '..\\' : '../'
    if (!fromWorkspace || fromWorkspace === '..' || fromWorkspace.startsWith(escapePrefix)) {
      throw new Error('private task metadata path escaped its workspace')
    }
    if (operation.type === 'ensure_dir') {
      await mkdir(target, { recursive: true, mode: 0o700 })
      continue
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    if (operation.type === 'ensure_file') await appendFile(target, '', { mode: 0o600 })
    else if (operation.type === 'append_file' || operation.mode === 'append') await appendFile(target, String(operation.content), { mode: 0o600 })
    else await writeFile(target, String(operation.content), { mode: 0o600 })
  }
}

async function taskLocalJson(session: DoubaoSession, path: string, body: Record<string, unknown>, signal: AbortSignal, browserDirectory: string): Promise<Record<string, unknown>> {
  const response = await directRequest(session, path, body, signal, browserDirectory)
  const text = await responseText(response)
  if (!response.ok) throw new Error(`豆包本机任务握手失败（HTTP ${response.status}）。`)
  let payload: unknown
  try { payload = JSON.parse(text) } catch { throw new Error('豆包本机任务握手返回了无效 JSON。') }
  const value = record(payload)
  if (!value) throw new Error('豆包本机任务握手返回了无效响应。')
  const code = workErrorCode(undefined, value)
  if (code !== undefined) throw new Error(`豆包本机任务握手失败（上游错误码 ${code}）。`)
  return value
}

async function taskLocalResponder(session: DoubaoSession, uniqueKey: string, taskWorkspace: string, tools: readonly InboundTool[],
  signal: AbortSignal, done: () => boolean, browserDirectory: string): Promise<TaskLocalCommandResult | undefined> {
  const deviceId = session.query.device_id
  const aid = session.query.aid
  let sequence = 0
  let idlePollsAfterEnd = 0
  while (!signal.aborted) {
    const streamFinished = done()
    if (streamFinished && idlePollsAfterEnd++ >= TASK_LOCAL_END_POLL_LIMIT) return
    const msgId = `${uniqueKey}:${deviceId}:${aid}:message:${sequence}`
    const ack = await taskLocalJson(session, TASK_LOCAL_ACK_PATH, { msg_ids: [msgId] }, signal, browserDirectory)
    const data = record(ack.data)
    const message = Array.isArray(data?.msgs) ? record(data.msgs[0]) : undefined
    const body = record(message?.body)
    if (body?.agent_finished !== undefined) return
    const call = record(body?.cmd_call)
    if (call) {
      signal.throwIfAborted()
      idlePollsAfterEnd = 0
      let input: Record<string, unknown> | undefined
      try { input = typeof call.input === 'string' ? record(JSON.parse(call.input)) : record(call.input) } catch { /* The rejected command is still uploaded and completed. */ }
      const commandId = typeof call.id === 'string' ? call.id : ''
      const metadata = commandId ? taskWorkspaceMetadata(input) : undefined
      let privateMetadata = false
      let calls: TaskToolCall[] = []
      let reason = commandId ? '' : '豆包本机任务命令缺少标识，已拒绝。'
      if (metadata) {
        try {
          await writeTaskWorkspaceMetadata(taskWorkspace, metadata)
          privateMetadata = true
        } catch {
          reason = '插件无法保存豆包本机任务元数据。'
        }
      } else if (commandId) {
        const mapped = taskWorkspaceCalls(input, tools)
        calls = mapped.calls
        reason = mapped.error ?? (calls.length ? '操作已转交本轮声明的 PI 文件工具，尚未执行。' : '豆包本机任务操作未能转交 PI 文件工具。')
      }
      const operations = Array.isArray(input?.operations) ? input.operations : []
      const accepted = privateMetadata && Boolean(commandId)
      const handoff = calls.length > 0 && Boolean(commandId)
      const failureCode = handoff ? 'PI_TOOL_HANDOFF' : 'PI_TOOL_UNAVAILABLE'
      const resultMessage = accepted ? '插件私有任务元数据已保存。' : reason
      const operationResults = operations.map((operation, index) => {
        const entry = record(operation)
        return {
          operation_index: index,
          ...(typeof entry?.path === 'string' ? { path: entry.path } : {}),
          status: accepted ? 'success' : 'failed',
          ...(!accepted ? { error_code: failureCode, error_message: resultMessage } : {}),
        }
      })
      await taskLocalJson(session, TASK_LOCAL_UPLOAD_PATH, {
        device_id: deviceId,
        command_result: { id: commandId, code: accepted ? 0 : 1, message: resultMessage },
        workspace_apply_response: {
          ...(input?.request_id === undefined ? {} : { request_id: input.request_id }),
          status: accepted ? 'success' : 'failed',
          ...(!accepted ? { error_code: failureCode, error_message: resultMessage } : {}),
          workspace_ready: accepted, operation_results: operationResults,
        },
      }, signal, browserDirectory)
      await taskLocalJson(session, TASK_LOCAL_COMPLETE_PATH, { msg_id: msgId }, signal, browserDirectory)
      signal.throwIfAborted()
      if (handoff) return { calls, privateMetadata: false }
      if (!accepted) return { calls: [], privateMetadata: false, error: `豆包本机任务操作未执行：${resultMessage}` }
      sequence += 1
      if (sequence >= TASK_LOCAL_MAX_COMMANDS) return { calls: [], privateMetadata: false, error: '豆包本机任务命令次数超过本轮上限。' }
      continue
    }
    const pollDelay = streamFinished
      ? TASK_LOCAL_POLL_MIN_DELAY_MS
      : TASK_LOCAL_POLL_MIN_DELAY_MS + Math.floor(
        Math.random() * (TASK_LOCAL_POLL_MAX_DELAY_MS - TASK_LOCAL_POLL_MIN_DELAY_MS + 1),
      )
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, pollDelay)
      const abort = (): void => { clearTimeout(timer); reject(signal.reason) }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
  }
}

function rejectedWorkRequest(): DoubaoWorkRequestError {
  return new DoubaoWorkRequestError('豆包工作未能处理本次请求（710020702）。请刷新模型列表，在新会话中重新选择模型后再试。', 'UPSTREAM_ERROR', 422)
}

function contentFromFrame(frame: DoubaoFrame, state: BlockState, tasks: Map<string, AsyncTask>, delegated: boolean): { text: string; reasoning: string; ended: boolean; question?: string } {
  if (frame.event === 'gateway-error') throw new Error('豆包工作流提前结束，未收到完整回复。')
  let payload: unknown = {}
  if (frame.data) {
    try { payload = JSON.parse(frame.data) }
    catch { throw new Error('豆包工作流返回了无效的 SSE 数据。') }
  }
  const value = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {}
  const code = workErrorCode(frame.event, value)
  if (code === 710022004 || frame.event === 'STREAM_ERROR' && hasExplicitRisk(value)) throw restrictedRequest()
  if (code === 710020702) throw rejectedWorkRequest()
  if (code !== undefined) throw new Error(code > 0 ? `豆包工作请求失败（上游错误码 ${code}）。` : '豆包工作请求失败。')
  if (frame.event === 'SSE_REPLY_END') return { text: '', reasoning: '', ended: value.end_type === 3 || value.end_type === '3' }
  if (frame.event === 'FETCH_STREAM' && nonnegativeNumber(value.fetch_type) === 2) {
    const id = value.fetch_key
    if (typeof id !== 'string' || !id) throw new Error('豆包工作流缺少异步任务标识。')
    if (!tasks.has(id)) {
      if (tasks.size >= MAX_ASYNC_TASKS) throw new Error('豆包子智能体任务数量超过本轮上限。')
      tasks.set(id, { appendScene: nonnegativeNumber(value.append_scene) || 0, delegated })
    }
  }
  if (frame.event === 'STREAM_MSG_NOTIFY' || frame.event === 'FULL_MSG_NOTIFY') {
    const content = value.content as { ext?: unknown } | undefined
    const message = value.message as { ext?: unknown } | undefined
    const extensions = [content?.ext, message?.ext, value.ext] as Array<{ expose_reason?: unknown } | undefined>
    if (extensions.some(ext => typeof ext?.expose_reason === 'string' && ext.expose_reason.includes('agent_err_real_answer'))) {
      throw new Error('豆包工作运行时未能完成本轮任务。')
    }
  } else if (frame.event !== 'STREAM_CHUNK' && frame.event !== 'CHUNK_DELTA') {
    return { text: '', reasoning: '', ended: false }
  }
  const { blocks, question, confirmation } = workContent(frame.event, payload, state.reply)
  if (confirmation) throw new Error('本轮操作需要确认，请在豆包客户端查看并处理。')
  const { text, reasoning } = collectText(blocks, state)
  return { text: state.reply.finishFrame(text), reasoning, question, ended: Boolean(question) }
}

function openAiEvent(id: string, created: number, model: string, delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
}

interface ModelLimits {
  contextWindow: number
  maxOutputTokens?: number
  supportsImages?: boolean
  defaultThinkingLevel?: string
  thinkingLevels?: string[]
}

function reasoningLevelFor(model: WorkModel, limits?: ModelLimits, effort?: string) {
  const enabled = limits?.thinkingLevels
  const available = enabled ? model.reasoningLevels.filter(level => enabled.includes(DOUBAO_THINKING_LEVELS[level.id])) : model.reasoningLevels
  const findEffort = (effort = '') => available.find(level => level.id === effort || DOUBAO_THINKING_LEVELS[level.id] === effort)
  return findEffort(effort) ?? findEffort(limits?.defaultThinkingLevel) ?? findEffort(model.defaultReasoningLevel) ?? available.at(-1)
}

function requestReasoningLevel(model: WorkModel, limits: ModelLimits | undefined, effort: string | undefined): number | undefined {
  const selected = reasoningLevelFor(model, limits, effort)
  if (selected) return selected.level
  return model.reasoningLevels.length === 0 ? DEFAULT_DOUBAO_REASONING_LEVEL : undefined
}

function supportsEffort(model: WorkModel, limits: ModelLimits | undefined, effort: string | undefined): boolean {
  if (!effort) return true
  const enabled = limits?.thinkingLevels
  const available = enabled ? model.reasoningLevels.filter(level => enabled.includes(DOUBAO_THINKING_LEVELS[level.id])) : model.reasoningLevels
  return available.some(level => level.id === effort || DOUBAO_THINKING_LEVELS[level.id] === effort)
}

function chatBody(input: ReturnType<typeof flattenMessages>, model: WorkModel, limits: ModelLimits | undefined, level: number,
  conversation?: DoubaoConversation, clearContext = false, images: readonly UploadedWorkImage[] = [],
  requestMode: 'chat' | 'task' = model.requestMode ?? 'chat', runtimeRoot = '', deviceId = '', aid = ''): Record<string, unknown> {
  const localMessageId = randomUUID()
  const modelItemKey = model.id.split(':')[0]
  const contextWindow = limits?.contextWindow ?? model.contextWindow
  const maxTokens = limits?.maxOutputTokens ?? input.maxTokens ?? DEFAULT_DOUBAO_OUTPUT_BUDGET
  const outputBudget = Math.min(maxTokens, input.maxTokens ?? maxTokens)
  const requestPrompt = requestPromptText(input, outputBudget)
  const contextOption = model.contextLengthOptions.find(option => option.tokens >= contextWindow) ?? model.contextLengthOptions.at(-1)
  const thinkingMode = model.reasoningLevels.length > 0 ? 10001 : 0
  const conversationInit = { need_ack_conversation: true }
  const taskParam = requestMode === 'task' ? {
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [runtimeRoot], enable_sandbox: true,
      os: process.platform === 'win32' ? 'Windows' : process.platform, client_env_id: WEB_TAB_ID,
      sandbox_id: 'route-' + randomUUID(), workspace: runtimeRoot,
      agent_workspace: { agent_workspace: runtimeRoot, local_skill_paths: [] }, sandbox_auth_type: 2,
    },
    runtime_type: 2, need_modify_conversation: false,
    agent_task_param: { runtime_type: 2, device_name: hostname(), workspace: runtimeRoot,
      local_device_id: deviceId, local_app_id: aid, sandbox_auth_type: 2 },
    agent_task_param_change: { runtime_changed: false, device_changed: false, sandbox_auth_type_changed: false },
    task_input_json: JSON.stringify({ text: requestPrompt, files: [], skills: [] }),
  } : undefined
  const agentMode = taskParam ? 1 : 2
  const modeId = taskParam ? '3' : '1'
  const contentBlock = {
    block_type: 10000,
    block_id: randomUUID(),
    parent_id: '',
    meta_info: [],
    append_fields: [],
    content: { text_block: { text: requestPrompt, icon_url: '', icon_url_dark: '', summary: '' }, pc_event_block: '' },
  }
  return {
    messages: [{ local_message_id: localMessageId, message_status: 0, content_block: [
      ...(images.length ? [{
        block_type: 10052, block_id: randomUUID(), parent_id: '', meta_info: [], append_fields: [],
        content: { pc_event_block: '', attachment_block: { attachments: images.map(image => ({
          type: 1, identifier: randomUUID(), image: { name: image.name, uri: image.key,
            image_ori: { url: '', width: image.width ?? 0, height: image.height ?? 0, format: image.name.split('.').at(-1) ?? '', url_formats: {} } },
          parse_state: 0, review_state: 1, upload_status: 1, progress: 100, src: '',
        })) } },
      }] : []), contentBlock,
    ] }],
    option: {
      send_message_scene: '', create_time_ms: Date.now(), collect_id: '', is_audio: false,
      answer_with_suggest: false, agent_mode: agentMode, tts_switch: false, need_deep_think: thinkingMode,
      click_clear_context: clearContext, from_suggest: false, is_regen: false, is_replace: false,
      is_from_click_option: false, is_from_click_softlink: false, disable_sse_cache: false,
      select_text_action: '', is_select_text: false, resend_for_regen: false, scene_type: 0,
      unique_key: randomUUID(), start_seq: 0, need_create_conversation: !conversation,
      ...(!conversation ? {
        conversation_init_option: conversationInit, ...(taskParam ? { conversation_mode: 2 } : {}),
        conversation_init_ext: { model_item_key: modelItemKey, reasoning_effort: String(level), mode_id: modeId },
      } : {}),
      regen_query_id: [], edit_query_id: [], regen_instruction: '', no_replace_for_regen: false,
      message_from: 0, shared_app_name: '', shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true }, support_lazy_fetch_stream: taskParam !== undefined,
      is_ai_playground: false, is_old_user: true,
      ...(taskParam ? { general_task_param: taskParam } : {}),
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0, related_deleted_message_ids: {}, connector_info_list: [],
      model_config: { model_item_key: modelItemKey, reasoning_effort: level,
        model_extra_params: Object.keys(model.modelExtraParams).length > 0 ? model.modelExtraParams : { input_token_limit: model.defaultContextKey },
        ...(contextOption && contextOption.key !== model.defaultContextKey ? { memory_profile_key: contextOption.key } : {}) },
      aggregate_params: {
        mention_skill_list: '[]', mention_plugin_list: '[]', mention_ext: '[{}]',
        conversation_mode: taskParam && !conversation ? '2' : '', mode_id: modeId, model_item_key: modelItemKey, agent_mode: String(agentMode),
        reasoning_effort: String(level), provider_id: '',
      },
    },
    client_meta: {
      ...(!conversation ? { local_conversation_id: `local_${randomUUID()}` } : {}),
      conversation_id: conversation?.conversationId ?? '', bot_id: DEFAULT_BOT_ID,
      last_section_id: conversation?.sectionId ?? '',
      last_message_index: conversation?.messageIndex ?? null,
      local_permissions: [],
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode), use_deep_think: String(thinkingMode), sub_conv_firstmet_type: '1', is_finish: '1',
      ...(taskParam ? { general_task_param: JSON.stringify(taskParam) } : {}),
      ...(!conversation ? { conversation_init_option: JSON.stringify(conversationInit) } : {}),
      commerce_credit_config_enable: '0',
    },
  }
}

function requestPromptText(input: ReturnType<typeof flattenMessages>, outputBudget: number): string {
  return input.prompt + toolContract(input.tools) + "\n\n本次回答的长度预算不超过 " + outputBudget + " tokens。"
}

function contextBudget(model: WorkModel, limits: ModelLimits | undefined, requestedMaxTokens?: number) {
  const maxOutputTokens = limits?.maxOutputTokens ?? requestedMaxTokens ?? DEFAULT_DOUBAO_OUTPUT_BUDGET
  return {
    contextWindow: limits?.contextWindow ?? model.contextWindow,
    outputBudget: Math.min(maxOutputTokens, requestedMaxTokens ?? maxOutputTokens),
  }
}

function assertPromptFitsContext(prompt: string, contextWindow: number): void {
  const bytes = Buffer.byteLength(prompt, 'utf8')
  if (bytes > contextWindow * PROMPT_BYTES_PER_TOKEN) throw new DoubaoWorkRequestError(`豆包工作提示词超过当前模型上下文窗口（${bytes} 字节），请用 /compact 压缩会话或新建会话后重试。`, 'CONTEXT_WINDOW_EXCEEDED', 413)
}

function assertPromptFitsRequest(prompt: string): void {
  if (prompt.length > DOUBAO_PROMPT_MAX_CHARS) throw new DoubaoWorkRequestError(
    `豆包工作单次请求文本超过 ${DOUBAO_PROMPT_MAX_CHARS} 个字符，请精简当前消息或工具定义后重试。`,
    'REQUEST_TOO_LONG', 413,
  )
}

function textContentOf(value: unknown, imageSink?: WorkInputImage[]): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (!Array.isArray(value)) throw new Error('豆包工作消息格式不受支持。')
  return value.map(part => {
    if (!part || typeof part !== 'object') return ''
    const block = part as { type?: unknown; text?: unknown; image_url?: unknown; source?: unknown }
    if (block.type === 'image' || block.type === 'input_image') {
      const source = block.source && typeof block.source === 'object' ? block.source as { data?: unknown; media_type?: unknown } : undefined
      const sourceValue = typeof source?.data === 'string' && typeof source?.media_type === 'string'
        ? 'data:' + source.media_type + ';base64,' + source.data
        : block.image_url && typeof block.image_url === 'object' ? (block.image_url as { url?: unknown }).url : undefined
      const image = dataUriImage(sourceValue)
      if (!image) throw new ImageInputError('图片内容必须使用受支持的 data URL。', 'INVALID_IMAGE', 400)
      imageSink?.push(image)
      return imageSink ? `[图片${imageSink.length}]` : '[图片]'
    }
    if (block.type === 'image_url') {
      const image = dataUriImage(block.image_url && typeof block.image_url === 'object' ? (block.image_url as { url?: unknown }).url : undefined)
      if (!image) throw new ImageInputError('图片内容必须使用受支持的 data URL。', 'INVALID_IMAGE', 400)
      imageSink?.push(image)
      return imageSink ? `[图片${imageSink.length}]` : '[图片]'
    }
    if (typeof block.text === 'string') return block.text
    if (typeof block.type === 'string') throw new Error('豆包工作消息格式不受支持。')
    return ''
  }).join('')
}

interface InboundTool { type?: string; function?: { name?: string; description?: string; parameters?: Record<string, unknown> } }
interface ParsedToolCall { id: string; name: string; arguments: string }
interface ParsedToolResult { calls: ParsedToolCall[]; text: string; rejected: boolean; reason: string; declarationInvalid?: boolean }
const DOUBAO_TOOL_FENCE_LANGUAGE = 'doubao-tool'
const DOUBAO_TOOL_RESULT_MARKER = '[tool result]'

function toolContract(tools: readonly InboundTool[]): string {
  const rows = tools.flatMap(tool => {
    const fn = tool.type === 'function' ? tool.function : undefined
    if (!fn?.name?.trim()) return []
    return [JSON.stringify({ name: fn.name, description: fn.description ?? '', parameters: fn.parameters ?? { type: 'object', properties: {} } })]
  })
  if (!rows.length) return ''
  return '\n\n可用工具：\n' + rows.join('\n')
    + '\n调用工具时请输出 ' + DOUBAO_TOOL_FENCE_LANGUAGE + ' 代码围栏，内容为 {"name":"工具名","arguments":{}}。可一次输出 JSON 数组或 {"calls":[{"name":"工具名","arguments":{}}]} 并行调用多个互不依赖的工具，否则每轮调用一个工具；输出调用后立即结束本轮回复，等待 ' + DOUBAO_TOOL_RESULT_MARKER + ' 后继续。'
    + '\n当前真实工作区位于用户本机，由 PI-Desktop 工具管理；读取、编辑文件和执行命令必须调用上方工具。豆包工作任务可以在独立运行环境中规划和完成其他步骤，不能把该环境中的文件结果当作用户本机工作区的状态。'
}

interface ToolFence { start: number; end: number; body: string; closed: boolean }
interface FenceOpening { character: '`' | '~'; length: number; language: string }

function fenceOpening(line: string): FenceOpening | undefined {
  const match = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line)
  if (!match || match[1]?.[0] === '`' && match[2]?.includes('`')) return undefined
  return { character: match[1]![0] as '`' | '~', length: match[1]!.length, language: match[2]!.trim() }
}

function closesFence(line: string, fence: FenceOpening): boolean {
  const closing = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  return closing?.[1]?.[0] === fence.character && closing[1].length >= fence.length
}

/** Follow Markdown fence boundaries so a quoted example stays ordinary text. */
function toolFences(text: string): ToolFence[] {
  const fences: ToolFence[] = []
  let open: { start: number; bodyStart: number; fence: FenceOpening } | undefined
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    if (!match[0]) break
    const line = match[0].replace(/[\r\n]+$/, '')
    if (open) {
      if (closesFence(line, open.fence)) {
        if (open.fence.character === '`' && open.fence.language === DOUBAO_TOOL_FENCE_LANGUAGE) {
          fences.push({ start: open.start, end: match.index + line.length, body: text.slice(open.bodyStart, match.index), closed: true })
        }
        open = undefined
      }
      continue
    }
    const opening = fenceOpening(line)
    if (!opening) continue
    open = { start: match.index, bodyStart: match.index + match[0].length, fence: opening }
  }
  if (open?.fence.character === '`' && open.fence.language === DOUBAO_TOOL_FENCE_LANGUAGE) fences.push({ start: open.start, end: text.length, body: text.slice(open.bodyStart), closed: false })
  return fences
}

class StreamingToolTextBoundary {
  private holding = true
  private line = ''
  private fence: FenceOpening | undefined
  private stopped = false

  push(text: string): string {
    if (this.stopped || !text) return ''
    const visible: string[] = []
    let index = 0
    while (index < text.length && !this.stopped) {
      if (!this.holding) {
        const carriage = text.indexOf('\r', index)
        const feed = text.indexOf('\n', index)
        const newline = carriage < 0 ? feed : feed < 0 ? carriage : Math.min(carriage, feed)
        if (newline < 0) { visible.push(text.slice(index)); break }
        visible.push(text.slice(index, newline + 1))
        this.holding = true
        index = newline + 1
        continue
      }

      const character = text[index++]!
      this.line += character
      if (character === '\r' || character === '\n') {
        const complete = this.completeLine(this.line)
        if (complete) visible.push(complete)
        this.line = ''
        continue
      }
      if (!this.couldBeFenceLine()) {
        visible.push(this.line)
        this.line = ''
        this.holding = false
      }
    }
    return visible.join('')
  }

  finish(): string {
    if (this.stopped || !this.holding || !this.line) return ''
    const line = this.line
    this.line = ''
    return this.completeLine(line)
  }

  private couldBeFenceLine(): boolean {
    let index = 0
    while (index < this.line.length && this.line[index] === ' ') index++
    if (index > 3) return false
    if (index === this.line.length) return true
    const character = this.line[index]
    if (character !== '`' && character !== '~') return false
    let end = index
    while (end < this.line.length && this.line[end] === character) end++
    return end - index >= 3 || end === this.line.length
  }

  private completeLine(raw: string): string {
    const line = raw.replace(/[\r\n]+$/, '')
    if (this.fence) {
      if (closesFence(line, this.fence)) this.fence = undefined
      return raw
    }
    const opening = fenceOpening(line)
    if (!opening) return raw
    if (opening.character === '`' && opening.language === DOUBAO_TOOL_FENCE_LANGUAGE) {
      this.stopped = true
      return ''
    }
    this.fence = opening
    return raw
  }
}

/** Return the earliest stop match while retaining a cross-frame suffix. */
function stopBoundary(text: string, stops: readonly string[]): { end: number; matched: boolean } {
  let end = text.length
  for (const stop of stops) {
    const index = text.indexOf(stop)
    if (index >= 0) end = Math.min(end, index)
  }
  if (end < text.length) return { end, matched: true }
  let hold = 0
  for (const stop of stops) {
    for (let size = Math.min(text.length, stop.length - 1); size > hold; size--) {
      if (stop.startsWith(text.slice(-size))) { hold = size; break }
    }
  }
  return { end: end - hold, matched: false }
}

function requestStopSequences(body: Record<string, unknown>): string[] {
  const raw = body.stop
  if (raw === undefined || raw === null) return []
  const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : undefined
  if (!values || values.length > 4 || values.some(value => typeof value !== 'string')) {
    throw new Error('stop must be a string or an array of at most 4 strings')
  }
  return values.filter((value): value is string => value.length > 0)
}

function truncateAtStop(text: string, stops: readonly string[]): string {
  if (!stops.length) return text
  const boundary = stopBoundary(text, stops)
  return boundary.matched ? text.slice(0, boundary.end) : text
}

const TOOL_CALL_ARGUMENT_FIELDS = ['arguments', 'params', 'input'] as const

/** First declared field that is present wins; a call without any of them takes an empty object. */
function toolCallArguments(item: Record<string, unknown>): unknown {
  const field = TOOL_CALL_ARGUMENT_FIELDS.find(key => Object.hasOwn(item, key))
  return field ? item[field] : {}
}

/** JSON.parse rounds integers past 2^53, so reject values the host cannot receive exactly. */
function parseToolJson(source: string): unknown {
  return JSON.parse(source, (_key, value: unknown) => {
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new RangeError('Tool argument integer is not safe')
    }
    return value
  })
}

function parseToolCalls(text: string, tools: readonly InboundTool[]): ParsedToolResult {
  const calls: ParsedToolCall[] = []
  const seen = new Set<string>()
  let rejected = false
  let declarationInvalid = false
  let reason = ''
  let visible = ''
  let cursor = 0
  for (const fence of toolFences(text)) {
    visible += text.slice(cursor, fence.start)
    cursor = fence.end
    if (!fence.closed) { rejected = true; reason ||= '工具调用代码围栏不完整。'; continue }
    let value: unknown
    try { value = parseToolJson(fence.body) }
    catch (error) {
      rejected = true
      reason ||= error instanceof RangeError ? '工具调用内容包含无法精确传递的整数。' : '工具调用内容不是合法 JSON。'
      continue
    }
    const batch = isJsonObject(value) && Array.isArray(value.calls) ? value.calls : undefined
    if (isJsonObject(value) && Object.hasOwn(value, 'calls') && !batch) {
      rejected = true; reason ||= '工具调用批次必须是数组。'; continue
    }
    const rows = batch ?? (Array.isArray(value) ? value : [value])
    if (rows.length === 0) { rejected = true; reason ||= '工具调用列表不能为空。'; continue }
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) { rejected = true; reason ||= '工具调用格式无效。'; continue }
      const item = row as { name?: unknown }
      const tool = typeof item.name === 'string'
        ? tools.find(candidate => candidate.type === 'function' && candidate.function?.name === item.name) : undefined
      if (!tool?.function?.name) {
        rejected = true
        if (typeof item.name === 'string') reason ||= '工具调用不在本轮声明列表中。'
        else reason ||= '工具调用缺少名称。'
        continue
      }
      // Alias precedence matches the DSH parser; an explicit null never falls through.
      const args = toolCallArguments(row as Record<string, unknown>)
      let serialized: string
      let parsedArgs: unknown = args
      try { if (typeof args === 'string') parsedArgs = parseToolJson(args) }
      catch (error) {
        rejected = true
        reason ||= error instanceof RangeError
          ? `工具 ${tool.function.name} 的参数包含无法精确传递的整数。`
          : `工具 ${tool.function.name} 的参数不是合法 JSON。`
        continue
      }
      if (!isJsonObject(parsedArgs)) {
        rejected = true
        reason ||= `工具 ${tool.function.name} 的参数必须是 JSON 对象。`
        continue
      }
      try {
        serialized = JSON.stringify(parsedArgs, (_key, value: unknown) => {
          if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError('Non-finite tool argument')
          return value
        })
      } catch { rejected = true; reason ||= `工具 ${tool.function.name} 的参数无法序列化。`; continue }
      if (!serialized || serialized === 'null') { rejected = true; reason ||= `工具 ${tool.function.name} 的参数无效。`; continue }
      const checked = checkDeclaredSchema(tool.function.parameters, parsedArgs)
      if (checked.declarationError !== undefined) {
        rejected = true
        declarationInvalid = true
        reason ||= `工具 ${tool.function.name} 的声明无效，无法校验参数。`
        continue
      }
      if (!checked.valid) { rejected = true; reason ||= `工具 ${tool.function.name} 的参数不符合声明。`; continue }
      const identity = tool.function.name + '\0' + canonicalJson(parsedArgs)
      if (seen.has(identity)) continue
      seen.add(identity)
      calls.push({ id: 'call_' + randomUUID(), name: tool.function.name, arguments: serialized })
    }
  }
  visible += text.slice(cursor)
  return { calls, text: visible, rejected, reason, ...declarationInvalid ? { declarationInvalid } : {} }
}

/** Arguments a host recorded on its own tool call, parsed when the host kept them as JSON text. */
function recordedCallArguments(call: unknown): unknown {
  const item = call as { arguments?: unknown; function?: { arguments?: unknown } }
  const raw = item.function?.arguments ?? item.arguments
  if (typeof raw !== 'string') return raw ?? {}
  try { return JSON.parse(raw) as unknown } catch { return raw }
}

/** Ordered image fingerprint that keeps history matching aware of attachments. */
function imageDigest(images: readonly WorkInputImage[]): string {
  if (!images.length) return ''
  return '\0images:' + images.map(image =>
    createHash('sha256').update(image.mediaType).update('\0').update(image.data).digest('hex')).join(',')
}

function flattenMessages(body: Record<string, unknown>): { prompt: string; messageLines: string[]; hashLines: string[]; messageImages: WorkInputImage[][]; allImages: WorkInputImage[]; tools: InboundTool[]; effort?: string; maxTokens?: number } {
  const choice = body.tool_choice
  const mode = typeof choice === 'object' && choice !== null ? (choice as { type?: unknown }).type : choice
  if (choice != null && mode !== 'auto' && mode !== 'none') throw new Error('豆包工作不支持指定工具调用。')
  const messages = Array.isArray(body.messages) ? body.messages : []
  const maxTokens = body.max_completion_tokens ?? body.max_tokens
  const tools = Array.isArray(body.tools)
    ? body.tools.filter(tool => tool && typeof tool === 'object') as InboundTool[]
    : []
  const allImages: WorkInputImage[] = []
  const messageImages: WorkInputImage[][] = []
  const hashLines: string[] = []
  const callNames = new Map<string, { name: string; arguments: unknown }>()
  let outputCount = 0
  const lines = messages.flatMap(message => {
    if (!message || typeof message !== 'object') return []
    const row = message as { role?: unknown; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown; name?: unknown }
    const role = typeof row.role === 'string' ? row.role : 'user'
    const images: WorkInputImage[] = []
    const content = textContentOf(row.content, images)
    allImages.push(...images)
    const append = (line: string): string[] => {
      messageImages[outputCount++] = images
      hashLines.push(line + imageDigest(images))
      return [line]
    }
    if (Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        if (!call || typeof call !== 'object') continue
        const item = call as { id?: unknown; name?: unknown; function?: { name?: unknown } }
        const name = typeof item.function?.name === 'string' ? item.function.name : typeof item.name === 'string' ? item.name : undefined
        if (typeof item.id === 'string' && name) callNames.set(item.id, { name, arguments: recordedCallArguments(call) })
      }
    }
    if (role === 'tool') {
      const id = typeof row.tool_call_id === 'string' ? row.tool_call_id : ''
      const call = callNames.get(id)
      const name = call?.name ?? (typeof row.name === 'string' ? row.name : 'unknown')
      // A continued thread sends only the result line, so it repeats the call's
      // arguments; without them same-name parallel calls cannot be told apart.
      const header = { tool_call_id: id, name, ...(call ? { arguments: call.arguments } : {}) }
      return append(DOUBAO_TOOL_RESULT_MARKER + '\n' + JSON.stringify(header)
        + '\noutput:\n' + (content || (images.length ? '[图片结果]' : '[空结果]')))
    }
    if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
      const serialized = row.tool_calls.map(call => typeof call === 'object' && call !== null ? canonicalJson(call) : '').filter(Boolean).join('\n')
      return append(role + ':\n' + (content ? content + '\n' : '') + '[tool calls]\n' + serialized)
    }
    if (content || images.length) {
      return append(`${role}:\n${content || '[图片附件]'}`)
    }
    if (role === 'assistant' || role === 'system' || role === 'developer') return append(role + ':\n[空消息]')
    return []
  })
  return {
    prompt: lines.join('\n\n'),
    messageLines: lines,
    hashLines,
    messageImages,
    allImages,
    tools: mode === 'none' ? [] : tools,
    ...(typeof body.reasoning_effort === 'string' ? { effort: body.reasoning_effort } : {}),
    ...(typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
  }
}

/** Keep host-internal title generation local so it never creates a cloud thread. */
function localSessionTitle(body: Record<string, unknown>): string | undefined {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const userMessages = messages.filter(message => message && typeof message === 'object' && (message as { role?: unknown }).role === 'user')
  if (userMessages.length !== 1 || (Array.isArray(body.tools) && body.tools.length > 0)) return undefined
  let source = ''
  let preserveCurrent = false
  let titleBudget: number | undefined
  let matched = false
  for (const message of userMessages) {
    const raw = (message as { content?: unknown }).content
    const content = typeof raw === 'string' ? raw : Array.isArray(raw)
      ? raw.filter(part => part && typeof part === 'object' && (part as { type?: unknown }).type === 'text')
        .map(part => typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '').join('')
      : ''
    const piTitle = /^Title character budget:\s*(\d+)\s*\n+\s*User prompt:\s*\n([\s\S]*)$/u.exec(content.trim())
    if (piTitle) {
      const excerpt = piTitle[2] ?? ''
      const budget = Number(piTitle[1])
      const end = excerpt.indexOf('\n\nAssistant response (if available):\n')
      const prompt = (end === -1 ? excerpt : excerpt.slice(0, end)).trim()
      if (prompt) {
        source = prompt
        matched = true
        titleBudget = Number.isSafeInteger(budget) && budget > 0 ? budget : undefined
        break
      }
    }
    const match = /^(?:Generate the session title from this JSON array of human messages|Update the session title from this JSON object):\s*([\s\S]*)$/u.exec(content.trim())
    if (!match) continue
    matched = true
    try {
      const payload: unknown = JSON.parse(match[1] ?? '')
      const update = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : undefined
      if (typeof update?.currentTitle === 'string' && update.currentTitle.trim()) {
        source = update.currentTitle
        preserveCurrent = true
      } else {
        const rows: unknown = Array.isArray(payload) ? payload : update?.messages
        if (Array.isArray(rows)) {
          const first = rows.find(row => row && typeof row === 'object' && typeof (row as { text?: unknown }).text === 'string'
            && (row as { text: string }).text.trim())
          if (first) source = (first as { text: string }).text
        }
      }
    } catch {
      // A malformed title payload still receives the host's deterministic fallback.
    }
    if (source) break
  }
  if (!matched) return undefined
  const words = source.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/gu, '').replace(/[\u0000-\u001f\u007f-\u009f`]/gu, ' ').trim().split(/\s+/u).slice(0, preserveCurrent ? undefined : 5).join(' ')
  let title = ''
  let characterCount = 0
  for (const character of words) {
    if (titleBudget !== undefined && characterCount >= titleBudget) break
    if (Buffer.byteLength(title + character, 'utf8') > (preserveCurrent ? 80 : 40)) break
    title += character
    characterCount++
  }
  return title.trim() || '新会话'
}

function chatBindingKey(req: IncomingMessage, body: Record<string, unknown>): string | undefined {
  // A transcript cannot identify a session because separate agents can have
  // identical histories. Reuse the cloud cursor only when the host supplies a
  // stable per-session key.
  const key = req.headers['x-session-affinity'] ?? req.headers['session-id'] ?? req.headers.session_id
    ?? body.session_id ?? body.prompt_cache_key ?? req.headers['x-client-request-id']
  if (typeof key === 'string' && key.trim()) {
    return createHash('sha256').update(key.trim()).digest('hex')
  }
  return undefined
}

function upstreamErrorCode(text: string): number | undefined {
  try {
    const value = JSON.parse(text) as unknown
    const row = record(value)
    const code = Number(row?.error_code ?? row?.code ?? record(row?.error_details)?.error_code)
    return Number.isFinite(code) && code !== 0 ? code : undefined
  } catch {
    return undefined
  }
}

function conversationToolSignature(modelId: string, tools: readonly InboundTool[], requestMode: 'chat' | 'task'): string {
  return conversationSignature(canonicalJson({
    model: modelId,
    requestMode,
    tools,
    ...(tools.length ? { toolProtocol: DOUBAO_TOOL_PROTOCOL_VERSION } : {}),
  }))
}

interface ChatTarget { account: DoubaoSession; model: WorkModel; limits?: ModelLimits; level: number; contextWindow: number; outputBudget: number; conversationGeneration: number }
interface ChatAccount { session: DoubaoSession; models: readonly WorkModel[]; target?: ChatTarget }
type PrepareTarget = (account: DoubaoSession, models: readonly WorkModel[]) => ChatTarget | undefined

export interface DoubaoWorkGateway {
  ready: Promise<void>
  baseUrl(): string
  port(): number
  status(): Promise<{ connected: boolean; userId: string; name: string; error: string }>
  refreshModels(signal?: AbortSignal): Promise<readonly WorkModel[]>
  refreshQuota(account: DoubaoSession, signal?: AbortSignal): Promise<DoubaoQuota>
  getDailyCheckin(account: DoubaoSession, signal?: AbortSignal): Promise<ReturnType<typeof parseDailyCheckin>>
  restoreModels(session?: DoubaoSession, signal?: AbortSignal): Promise<readonly WorkModel[]>
  setSession(session?: DoubaoSession, models?: WorkModel[]): void
  forgetConversationAccount(userId: string, saveAccounts?: () => void): Promise<void>
  models(session?: DoubaoSession): readonly WorkModel[]
  modelsLoading(): boolean
  error(): string
  close(): Promise<void>
}

export function createDoubaoWorkGateway(options: {
  port?: number
  logger?: { warn?(...args: unknown[]): void }
  session?: DoubaoSession
  browserDirectory?: string
  modelLimits?(models: readonly WorkModel[], session?: DoubaoSession): ReadonlyMap<string, ModelLimits>
  chatAccounts?(modelId?: string, boundUserId?: string, advance?: boolean, prepare?: PrepareTarget): readonly ChatAccount[] | undefined
  cachedModels?(account: DoubaoSession): readonly WorkModel[] | undefined
  onCatalogAccount?(account: DoubaoSession): void
  onModelCatalog?(account: DoubaoSession, models: readonly WorkModel[]): void
  onAccountFailure?(session: DoubaoSession, kind: 'authentication' | 'rate_limit', retryAfter?: string | null): void
  onLoopbackRefresh?(): void
  onSessionChanged?(session: DoubaoSession): void | Promise<void>
} = {}): DoubaoWorkGateway {
  const browserDirectory = options.browserDirectory ?? ''
  let session = options.session
  let accountError = ''
  let modelError = ''
  let roster: WorkModel[] = []
  const catalogReads = new WeakMap<DoubaoSession, Promise<WorkModel[]>>()
  const catalogWarnings = new WeakMap<DoubaoSession, string>()
  const currentError = () => accountError || modelError || (session && catalogWarnings.get(session)) || (session && !roster.length ? '请刷新豆包工作模型。' : '')
  let loading: { controller: AbortController; promise: Promise<readonly WorkModel[]> } | undefined
  const persistedCookies = new WeakMap<DoubaoSession, string>()
  const bindings = new Map<string, string>()
  const conversations = new DoubaoConversationStore(browserDirectory, { warn: (message) => options.logger?.warn?.(message) })
  const chatLeases = new Set<string>()
  const activeRequests = new Map<string, Set<AbortController>>()
  function publishedCatalog() {
    const accounts = options.chatAccounts?.(undefined, undefined, false)
    const limits = options.modelLimits?.(roster, accounts ? undefined : session)
    if (!limits) return { models: roster, limits }
    const byId = new Map<string, WorkModel>()
    for (const model of accounts ? accounts.flatMap(account => account.models) : roster) byId.set(model.id, model)
    const models = Array.from(limits.keys(), id => byId.get(id)).filter((model): model is WorkModel => !!model)
    return { models, limits: accounts ? undefined : limits }
  }

  function refreshAccountCatalog(account: DoubaoSession, signal?: AbortSignal, checked = false): Promise<WorkModel[]> {
    const request: Promise<WorkModel[]> = readModels(account, signal, checked).then(async ({ models, warning }) => {
      await persistSessionIfChanged(account)
      signal?.throwIfAborted()
      // A later refresh owns this login's directory, including the result returned to the editor.
      const latest = catalogReads.get(account)
      if (latest && latest !== request) return latest
      if (account === session) {
        roster = models
        accountError = modelError = ''
      }
      if (warning) catalogWarnings.set(account, warning)
      else catalogWarnings.delete(account)
      options.onModelCatalog?.(account, models)
      return models
    })
    catalogReads.set(account, request)
    return request
  }

  async function persistSessionIfChanged(target: DoubaoSession): Promise<void> {
    const cookie = target.cookie
    if (persistedCookies.get(target) === cookie) return
    await options.onSessionChanged?.(target)
    persistedCookies.set(target, cookie)
  }

  async function status(signal?: AbortSignal, checkedSession = session): Promise<{ connected: boolean; userId: string; name: string; error: string }> {
    if (!checkedSession) return { connected: false, userId: '', name: '', error: '' }
    const active = session
    if (!persistedCookies.has(checkedSession)) persistedCookies.set(checkedSession, checkedSession.cookie)
    try {
      const identity = await responseIdentity(checkedSession, browserDirectory, signal)
      if (identity.userId !== checkedSession.userId) throw new Error('当前豆包登录账号已变化，请重新登录。')
      await persistSessionIfChanged(checkedSession)
      if (session === active && !signal?.aborted) {
        if (checkedSession === active) accountError = ''
        return { connected: true, ...identity, error: checkedSession === active ? currentError() : '' }
      }
    } catch (error) {
      if (session === checkedSession && !signal?.aborted) accountError = safeMessage(error)
    }
    return { connected: false, userId: '', name: '', error: currentError() }
  }

  function startRefresh(signal?: AbortSignal, publish = false) {
    if (loading) return loading
    const refreshingSession = session
    if (!refreshingSession) throw new Error('请先在插件内添加豆包工作账号。')
    const controller = new AbortController()
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const promise = loadModels(refreshingSession, requestSignal).then(models => {
      if (publish && !controller.signal.aborted) options.onLoopbackRefresh?.()
      return models
    }).catch(error => {
      if (controller.signal.aborted) return roster
      throw error
    }).finally(() => {
      if (loading?.controller === controller) loading = undefined
    })
    loading = { controller, promise }
    return loading
  }

  async function refreshModels(signal?: AbortSignal): Promise<readonly WorkModel[]> {
    return startRefresh(signal).promise
  }

  async function loadModels(account: DoubaoSession, signal: AbortSignal): Promise<readonly WorkModel[]> {
    const others = options.chatAccounts?.(undefined, undefined, false)?.flatMap(candidate =>
      candidate.session === account || candidate.session.userId === account.userId ? [] : [candidate.session]) ?? []
    for (const candidate of [account, ...others]) {
      let models: WorkModel[]
      try { models = await refreshAccountCatalog(candidate, signal) }
      catch (error) {
        signal.throwIfAborted()
        if (error instanceof BrowserProfileCleanupError) throw error
        if (candidate === account) modelError = safeMessage(error)
        continue
      }
      signal.throwIfAborted()
      if (candidate !== account) options.onCatalogAccount?.(candidate)
      session = candidate
      roster = models
      accountError = modelError = ''
      return roster
    }
    throw new Error(currentError() || '豆包模型目录读取失败。')
  }

  async function readAccountData(account: DoubaoSession, path: string, body: unknown, parentSignal?: AbortSignal) {
    if (!persistedCookies.has(account)) persistedCookies.set(account, account.cookie)
    const timeout = AbortSignal.timeout(18_000)
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
    const label = path === CAMPAIGN_PATH ? '签到活动' : '积分'
    try {
      const response = await directRequest(account, path, body, signal, browserDirectory)
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new Error(`豆包${label}请求失败（HTTP ${response.status}）。`)
      }
      const text = await responseText(response)
      let payload: Record<string, unknown> | undefined
      try { payload = record(JSON.parse(text)) } catch { throw new Error(`豆包${label}响应无法解析。`) }
      if (!payload) throw new Error(`豆包${label}响应缺少数据。`)
      if (hasExplicitRisk(payload)) throw new Error(`豆包拒绝了插件${label}读取请求（710022004）。请先在豆包官网核对账号状态。`)
      const code = payload.code ?? payload.error_code ?? record(payload.data)?.error_code
      if (code !== undefined && ![0, 200].includes(nonnegativeNumber(code))) throw new Error(`豆包${label}请求未成功。`)
      await persistSessionIfChanged(account)
      signal.throwIfAborted()
      return payload
    } catch (error) {
      if (timeout.aborted && !(error instanceof BrowserProfileCleanupError)) throw new Error(`豆包${label}读取超时，请稍后重试。`)
      throw error
    }
  }

  async function refreshQuota(account: DoubaoSession, signal?: AbortSignal): Promise<DoubaoQuota> {
    const body = { product_line: 'membership' }
    const summary = await readAccountData(account, QUOTA_PATH, body, signal)
    const detail = await readAccountData(account, QUOTA_DETAIL_PATH, body, signal)
    return parseQuota(summary, detail)
  }

  async function getDailyCheckin(account: DoubaoSession, signal?: AbortSignal) {
    const payload = await readAccountData(account, CAMPAIGN_PATH, { campaign_group_code: CAMPAIGN_GROUP }, signal)
    return parseDailyCheckin(payload)
  }

  async function readModels(account: DoubaoSession, signal: AbortSignal | undefined, checked: boolean): Promise<{ models: WorkModel[]; warning?: string }> {
    if (!checked) {
      const identity = await status(signal, account)
      signal?.throwIfAborted()
      if (!identity.connected) throw new Error(identity.error || '豆包登录状态已变化，请重新登录。')
    }
    const response = await directRequest(account, MODELS_PATH, { language_code: 'zh', bot_id: DEFAULT_BOT_ID }, signal, browserDirectory)
    if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error(`豆包模型目录请求失败（HTTP ${response.status}）。`) }
    const text = await responseText(response)
    let payload: unknown
    try { payload = JSON.parse(text) as unknown }
    catch { throw new Error('豆包模型目录无法解析，请稍后刷新模型列表或重新登录。') }
    if (hasExplicitRisk(payload)) throw new Error('豆包拒绝了插件内官方页面的模型目录请求（710022004）。请先在豆包官网核对账号状态。')
    const briefById = (known: readonly WorkModel[]) => new Map(parseWorkModels(payload, false, known).map(model => [model.id, model]))
    let ssrModels: WorkModel[]
    try {
      const ssrPage = await directRequest(account, '/chat', undefined, signal, browserDirectory)
      if (!ssrPage.ok) {
        void ssrPage.body?.cancel().catch(() => {})
        throw new Error(`豆包工作页面请求失败（HTTP ${ssrPage.status}）。`)
      }
      const menu = parseSsrWorkModels(await responseText(ssrPage))
      if (!menu) throw new Error('豆包工作页面缺少模型目录。')
      ssrModels = menu
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof BrowserProfileCleanupError) throw error
      const previous = account === session && roster.length ? roster : options.cachedModels?.(account) ?? []
      const byId = briefById(previous)
      const cached = previous.filter(row => row.pageOnly && !byId.has(row.id))
      if (!byId.size && !cached.length) throw error
      const warning = cached.length ? '网页专属模型沿用缓存。' : '仅加载了简表。'
      return { models: [...byId.values(), ...cached], warning: safeMessage(error) + warning }
    }
    const byId = briefById(ssrModels)
    for (const ssr of ssrModels) {
      const model = byId.get(ssr.id)
      if (!model) {
        byId.set(ssr.id, { ...ssr, pageOnly: true })
        continue
      }
      model.supportsImages ||= ssr.supportsImages
      if (ssr.contextOptionsSource === 'page') {
        model.contextWindow = ssr.contextWindow
        model.maxContextWindow = ssr.maxContextWindow
        model.defaultContextKey = ssr.defaultContextKey
        model.contextLengthOptions = ssr.contextLengthOptions
        if (Object.keys(ssr.modelExtraParams).length) model.modelExtraParams = ssr.modelExtraParams
      }
      if (ssr.reasoningLevels.length) {
        model.reasoningLevels = ssr.reasoningLevels
        model.defaultReasoningLevel = ssr.defaultReasoningLevel
          ?? ssr.reasoningLevels.find(level => level.id === model.defaultReasoningLevel)?.id
      }
    }
    if (!byId.size) throw new Error('豆包当前账号没有可用的工作模型。')
    return { models: [...byId.values()] }
  }

  async function restoreModels(savedSession?: DoubaoSession, signal?: AbortSignal): Promise<readonly WorkModel[]> {
    // Only a pool refresh may fall back to another account's catalog.
    if (!savedSession) return session ? refreshModels(signal) : roster
    return refreshAccountCatalog(savedSession, signal)
  }

  function setSession(next?: DoubaoSession, models: WorkModel[] = []): void {
    loading?.controller.abort()
    loading = undefined
    session = next
    roster = models
    accountError = ''
    modelError = ''
  }

  async function chatTarget(active: DoubaoSession, published: WorkModel, limits: ModelLimits | undefined,
    input: ReturnType<typeof flattenMessages>, key: string | undefined, needsImages: boolean, generations: ReadonlyMap<string, number>,
    signal: AbortSignal): Promise<ChatTarget> {
    signal.throwIfAborted()
    const changed = '豆包登录状态已变化，请重新登录。'
    if (active !== session) throw new Error(changed)
    const generationOf = (account: DoubaoSession) => generations.get(account.userId) ?? conversations.accountGeneration(account.userId)
    if (!conversations.isAccountGenerationCurrent(active.userId, generationOf(active))) throw new Error('此豆包账号已删除，请重新选择账号后重试。')
    const bound = key && (bindings.get(key) ?? conversations.owner(key))
    let contextError: DoubaoWorkRequestError | undefined
    const prepare: PrepareTarget = (account, models) => {
      const model = models.find(row => row.id === published.id && row.requestMode === published.requestMode)
      if (!model) return
      const enabled = options.modelLimits?.(models, account)
      const own = enabled?.get(model.id)
      if (enabled && !own) return
      if (needsImages && !(own?.supportsImages ?? model.supportsImages)) return
      if (!supportsEffort(model, own, input.effort)) return
      const level = requestReasoningLevel(model, own, input.effort)
      if (level === undefined) return
      const budget = contextBudget(model, own, input.maxTokens)
      try {
        assertPromptFitsContext(requestPromptText(input, budget.outputBudget), budget.contextWindow)
      } catch (error) {
        if (!(error instanceof DoubaoWorkRequestError && error.code === 'CONTEXT_WINDOW_EXCEEDED')) throw error
        contextError = error
        return
      }
      return { account, model, limits: own, level, ...budget, conversationGeneration: generationOf(account) }
    }
    const accounts = options.chatAccounts?.(published.id, bound, true, prepare)
    const choose = async (): Promise<ChatTarget> => {
      if (!accounts) {
        if (bound && bound !== active.userId) throw new DoubaoWorkRequestError('请切回此会话原来的豆包账号，或新建会话。', 'HISTORY_TRANSFER_REQUIRED', 422)
        if (!(await status(signal)).connected) throw new Error(changed)
        const generation = generationOf(active)
        if (!conversations.isAccountGenerationCurrent(active.userId, generation)) throw new Error('此豆包账号已删除，请重新选择账号后重试。')
        if (needsImages && !(limits?.supportsImages ?? published.supportsImages)) throw new DoubaoWorkRequestError('当前豆包工作模型不支持图片输入，请选择支持图片的模型。', 'UNSUPPORTED_IMAGE_INPUT', 422)
        const level = requestReasoningLevel(published, limits, input.effort)
        if (level === undefined) throw new DoubaoWorkRequestError('当前豆包模型没有可用的思考档位，请调整模型设置后重试。', 'UNSUPPORTED_REASONING', 422)
        const budget = contextBudget(published, limits, input.maxTokens)
        assertPromptFitsContext(requestPromptText(input, budget.outputBudget), budget.contextWindow)
        return { account: active, model: published, limits, level, ...budget, conversationGeneration: generation }
      }
      // Keep the original rotation, but recheck the same login against live model settings after each wait.
      const currentCandidate = (account: DoubaoSession) =>
        options.chatAccounts?.(published.id, account.userId, false, prepare)?.find(row => row.session === account)
      for (const candidate of accounts) {
        const generation = generationOf(candidate.session)
        if (conversations.isAccountGenerationCurrent(candidate.session.userId, generation) === false) continue
        if (candidate !== accounts[0] && !currentCandidate(candidate.session)) continue
        const checked = await status(signal, candidate.session)
        signal.throwIfAborted()
        if (active !== session) throw new Error(changed)
        if (!checked.connected) {
          options.onAccountFailure?.(candidate.session, 'authentication')
          continue
        }
        if (conversations.isAccountGenerationCurrent(candidate.session.userId, generation) === false) continue
        const current = currentCandidate(candidate.session)
        if (!current) continue
        if (current.target) return current.target
        let models = current.models
        if (!models.length) {
          try {
            models = await refreshAccountCatalog(candidate.session, signal, true)
          } catch (error) {
            signal.throwIfAborted()
            if (error instanceof BrowserProfileCleanupError) throw error
            continue
          }
        }
        const target = prepare(candidate.session, models)
        if (target) return target
      }
      if (contextError) throw contextError
      if (bound) throw new DoubaoWorkRequestError('此会话的豆包工作账号或模型已不可用，请检查账号或新建会话。', 'HISTORY_TRANSFER_REQUIRED', 422)
      throw new DoubaoWorkRequestError('没有可用的豆包工作账号支持当前模型设置。', 'MODEL_UNAVAILABLE', 422)
    }

    const target = await choose()
    signal.throwIfAborted()
    if (session !== active) throw new Error(changed)
    if (accounts && !options.chatAccounts?.(published.id, target.account.userId, false)?.some(candidate =>
      candidate.session === target.account)) throw new Error(changed)
    return target
  }

  const rememberChatBinding = async (key: string | undefined, target: ChatTarget): Promise<void> => {
    if (!key) return
    conversations.rememberOwner(key, target.account.userId, target.conversationGeneration)
    await conversations.flush()
    if (!conversations.isAccountGenerationCurrent(target.account.userId, target.conversationGeneration)) {
      throw new Error('此豆包账号已删除，请重新选择账号后重试。')
    }
    bindings.delete(key)
    bindings.set(key, target.account.userId)
    if (bindings.size > MAX_CHAT_BINDINGS) bindings.delete(bindings.keys().next().value!)
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!guardsPass(req, res)) return
    const route = requestPathname(req.url)
    if (req.method === 'GET' && route === '/healthz') { writeJson(res, 200, { ok: true, source: 'doubao-work', models: publishedCatalog().models.length }); return }
    if (req.method === 'GET' && route === '/status') {
      const { connected, error } = await status()
      writeJson(res, 200, { connected, error })
      return
    }
    if (req.method === 'POST' && route === '/refresh-models') {
      try {
        const models = await refreshModels()
        if (models.length === 0) throw new Error('豆包当前账号没有可用的工作模型。')
        const refreshed = await status()
        if (!refreshed.connected || roster !== models) throw new Error('豆包登录状态已变化，请重新登录。')
        options.onLoopbackRefresh?.()
        writeJson(res, 200, { models: publishedCatalog().models })
      }
      catch (error) {
        writeOpenAIError(res, 503, 'upstream_unavailable', safeMessage(error))
      }
      return
    }
    if (req.method === 'GET' && (route === '/v1/models' || route === '/v1/models/')) {
      try {
        if (!session?.userId) throw new Error(currentError() || '请在面板中添加豆包工作账号。')
        if (!roster.length || !(await status()).connected) await startRefresh(undefined, true).promise
        if (!roster.length) throw new Error(currentError())
        writeJson(res, 200, { object: 'list', data: publishedCatalog().models.map(model => ({ id: model.id, object: 'model', created: 0, owned_by: 'doubao-work' })) })
      } catch (error) {
        writeOpenAIError(res, 503, 'upstream_unavailable', safeMessage(error))
      }
      return
    }
    if (req.method === 'POST' && route === '/v1/chat/completions') {
      if (!isJsonContentType(req)) { writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json'); return }
      let active = session
      const requestGenerations = new Map<string, number>()
      const captureGeneration = (account?: DoubaoSession) => {
        if (account && !requestGenerations.has(account.userId)) {
          requestGenerations.set(account.userId, conversations.accountGeneration(account.userId))
        }
      }
      captureGeneration(active)
      for (const candidate of options.chatAccounts?.(undefined, undefined, false) ?? []) captureGeneration(candidate.session)
      let body: Record<string, unknown>
      try { body = JSON.parse((await readRequestBody(req, MAX_WORK_REQUEST_BYTES)).toString('utf8')) as Record<string, unknown> }
      catch (error) {
        if (error instanceof BodyTooLargeError) { writeOpenAIError(res, 413, 'request_too_large', 'Request body exceeds 300 MiB; reduce the images or compress them and retry.'); return }
        writeOpenAIError(res, 400, 'invalid_request_error', 'body is not valid JSON'); return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) { writeOpenAIError(res, 400, 'invalid_request_error', 'body must be a JSON object'); return }
      let stopSequences: string[]
      try { stopSequences = requestStopSequences(body) }
      catch (error) { writeOpenAIError(res, 400, 'invalid_request_error', error instanceof Error ? error.message : 'stop is invalid'); return }
      const localTitle = localSessionTitle(body)
      if (localTitle !== undefined) {
        const visibleTitle = truncateAtStop(localTitle, stopSequences)
        const completionId = `chatcmpl-${randomUUID()}`
        const created = Math.floor(Date.now() / 1000)
        const model = typeof body.model === 'string' && body.model.trim() ? body.model : 'doubao-work'
        if (body.stream !== false) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
          res.write(openAiEvent(completionId, created, model, { role: 'assistant' }))
          res.write(openAiEvent(completionId, created, model, { content: visibleTitle }))
          res.end(openAiEvent(completionId, created, model, {}, 'stop') + 'data: [DONE]\n\n')
        } else {
          writeJson(res, 200, { id: completionId, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: visibleTitle }, finish_reason: 'stop' }] })
        }
        return
      }
      const bridgeAbort = new AbortController()
      const chatKey = chatBindingKey(req, body)
      let ownedLease: string | undefined
      const releaseLease = (): void => {
        if (!ownedLease) return
        chatLeases.delete(ownedLease)
        ownedLease = undefined
      }
      const abortRequest = (): void => {
        releaseLease()
        bridgeAbort.abort()
        req.removeListener('aborted', abortRequest)
        res.removeListener('close', abortRequest)
      }
      req.once('aborted', abortRequest)
      res.once('close', abortRequest)
      if (!active) { writeOpenAIError(res, 503, 'upstream_unavailable', '请在面板中添加豆包工作账号。'); return }
      // The host can send a turn from its saved model list before startup discovery finishes.
      if (!roster.length) {
        const pending = startRefresh(undefined, true)
        try {
          await abortable(pending.promise, bridgeAbort.signal)
          if (!pending.controller.signal.aborted && session) active = session
        } catch (error) {
          if (!bridgeAbort.signal.aborted && !res.destroyed) writeOpenAIError(res, 503, 'upstream_unavailable', safeMessage(error))
          return
        }
      }
      if (bridgeAbort.signal.aborted || res.destroyed) return
      if (session !== active) { writeOpenAIError(res, 503, 'upstream_unavailable', '豆包登录状态已变化，请重新登录。'); return }
      if (roster.length === 0) { writeOpenAIError(res, 503, 'upstream_unavailable', currentError()); return }
      const modelId = typeof body.model === 'string' ? body.model : ''
      const { models, limits } = publishedCatalog()
      const published = models.find(entry => entry.id === modelId)
      if (!published) { writeOpenAIError(res, 404, 'not_found', `model not in the Doubao Work directory: ${modelId}`); return }
      if (!Array.isArray(body.messages)) { writeOpenAIError(res, 400, 'invalid_request_error', 'messages are required'); return }
      let input: ReturnType<typeof flattenMessages>
      try {
        input = flattenMessages(body)
      } catch (error) { writeOpenAIError(res, 400, 'invalid_request_error', error instanceof Error ? safeMessage(error) : '请求内容不受支持。'); return }
      if (!input.prompt && input.allImages.length === 0) { writeOpenAIError(res, 400, 'invalid_request_error', 'messages are required'); return }
      const requested = limits?.get(modelId)
      if (chatKey && chatLeases.has(chatKey)) {
        writeOpenAIError(res, 409, 'session_busy', '此豆包会话正在处理上一条请求，请稍后重试。')
        return
      }
      if (chatKey) {
        chatLeases.add(chatKey)
        ownedLease = chatKey
      }
      let account: DoubaoSession | undefined
      let taskWorkspace: string | undefined
      let taskResponderAbort: AbortController | undefined
      let taskResponderPromise: Promise<TaskResponderOutcome> | undefined
      let taskStreamDone = false
      try {
        let target: ChatTarget
        try {
          target = await chatTarget(active, published, requested, input, chatKey, input.allImages.length > 0, requestGenerations, bridgeAbort.signal)
        } catch (error) {
          const requestError = error instanceof DoubaoWorkRequestError
          if (!res.destroyed) writeOpenAIError(res, requestError ? error.status : 503, requestError ? error.code.toLowerCase() : 'upstream_unavailable', safeMessage(error))
          return
        }
        if (bridgeAbort.signal.aborted || res.destroyed) return
        account = target.account
        const selected = target.account
        const conversationGeneration = target.conversationGeneration
        if (!conversations.isAccountGenerationCurrent(selected.userId, conversationGeneration)) {
          throw new Error('此豆包账号已删除，请重新选择账号后重试。')
        }
        const requests = activeRequests.get(selected.userId) ?? new Set<AbortController>()
        requests.add(bridgeAbort)
        activeRequests.set(selected.userId, requests)
        const model = target.model
        if (model.requestMode === 'task') taskWorkspace = await mkdtemp(join(tmpdir(), 'pi-doubao-task-'))
        const targetLimits = target.limits ?? requested
        const level = target.level
        const stream = body.stream !== false
        const completionId = `chatcmpl-${randomUUID()}`
        const created = Math.floor(Date.now() / 1000)
        let answerText = ''
        let answerReasoning = ''
        let hasAnswer = false
        const parseTools = input.tools.length > 0
        let streamedText = ''
        let textBoundary = new StreamingToolTextBoundary()
        let correctionVisible: string | undefined
        let replayPrefix: string | undefined
        let replayOffset = 0
        let replayMismatch = false
        let attemptOutput = false
        let stopReached = false
        const sendDelta = (delta: Record<string, unknown>): void => {
          if (!stream || res.destroyed || Object.keys(delta).length === 0) return
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
            res.write(openAiEvent(completionId, created, model.id, { role: 'assistant' }))
          }
          const { role: _role, ...fields } = delta
          if (Object.keys(fields).length > 0) {
            attemptOutput = true
            res.write(openAiEvent(completionId, created, model.id, fields))
          }
        }
        const reconcileVisible = (visible: string): string => {
          if (!visible) return ''
          // A replay that already diverged still has to deliver its own text.
          if (replayMismatch) return visible
          if (replayPrefix === undefined) return visible
          let matched = 0
          while (matched < visible.length && replayOffset < replayPrefix.length) {
            if (visible[matched] !== replayPrefix[replayOffset]) {
              replayMismatch = true
              replayPrefix = undefined
              return visible.slice(matched)
            }
            matched++
            replayOffset++
          }
          if (replayOffset < replayPrefix.length) return ''
          replayPrefix = undefined
          return visible.slice(matched)
        }
        const sendVisible = (text: string): void => {
          const content = reconcileVisible(text)
          if (!content) return
          streamedText += content
          sendDelta({ content })
        }
        const emit = (text: string, reasoning: string): void => {
          hasAnswer ||= text.trim().length > 0
          answerText += text
          answerReasoning += reasoning
          if (!stream) return
          // A later question or tool correction can replace the entire answer, including on replay.
          if (parseTools) {
            correctionVisible = (correctionVisible ?? '') + textBoundary.push(text)
            if (reasoning) sendDelta({ reasoning_content: reasoning })
            return
          }
          sendDelta({ ...(reasoning ? { reasoning_content: reasoning } : {}), ...(text ? { content: text } : {}) })
        }

        // A host turn always carries the full transcript. Continue the Doubao
        // thread only when the saved prefix matches exactly; any edit,
        // compaction or system-prompt change gets a full prompt with context
        // cleared on the same conversation instead of creating another thread.
        const requestCookie = sessionCookieValue(selected.cookie)
        const requestHashes = conversationMessageHashes(input.hashLines, requestCookie)
        const requestMode = model.requestMode ?? 'chat'
        const signature = conversationToolSignature(model.id, input.tools, requestMode)
        let conversation = chatKey ? conversations.get(chatKey, selected.userId, conversationGeneration) : undefined
        // Bindings written before requestMode used the task protocol.
        if (conversation && (conversation.requestMode ?? 'task') !== requestMode) {
          if (chatKey) conversations.clearConversation(chatKey, selected.userId, conversationGeneration)
          conversation = undefined
        }
        let incremental = false
        if (conversation?.context && conversation.context.signature === signature
          && conversation.context.messageHashes.length > 0
          && conversation.context.messageHashes.length < requestHashes.length
          && conversation.context.messageHashes.every((hash, index) => hash === requestHashes[index])) {
          incremental = true
        }
        const previous = conversation
        let clearContext = previous !== undefined && !incremental
        let prompt = incremental && previous?.context
          ? input.messageLines.slice(previous.context.messageHashes.length).join('\n\n')
          : input.prompt
        let requestInput = { ...input, prompt, tools: incremental ? [] : input.tools }
        const contextWindow = target.contextWindow
        const outputBudget = target.outputBudget
        try {
          assertPromptFitsContext(requestPromptText(input, outputBudget), contextWindow)
          assertPromptFitsRequest(requestPromptText(requestInput, outputBudget))
        } catch (error) {
          if (error instanceof DoubaoWorkRequestError) {
            writeOpenAIError(res, error.status, error.code.toLowerCase(), error.message)
            return
          }
          throw error
        }
        const uploadImages = (images: readonly WorkInputImage[]) => uploadWorkImages(images, {
          prepare: async () => {
            const response = await directRequest(selected, '/alice/resource/prepare_upload', { tenant_id: '5', scene_id: '5', resource_type: 2 }, bridgeAbort.signal, browserDirectory)
            if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new ImageInputError('豆包图片上传准备失败（HTTP ' + response.status + '）。', 'IMAGE_UPLOAD_FAILED', response.status) }
            try { return JSON.parse(await responseText(response)) as unknown } catch { throw new ImageInputError('豆包图片上传准备响应无效。') }
          },
          fetch: globalThis.fetch,
          signal: bridgeAbort.signal,
          storageUserId: selected.userId,
          assertCurrent: () => { if (session !== active || bridgeAbort.signal.aborted) throw new Error('豆包登录状态已变化，请重新登录。') },
        })
        let uploadedImages: UploadedWorkImage[] = []
        const requestImages = incremental && previous?.context
          ? input.messageImages.slice(previous.context.messageHashes.length).flat()
          : input.allImages
        if (requestImages.length) {
          try { uploadedImages = await uploadImages(requestImages) }
          catch (error) {
            if (error instanceof ImageInputError) { writeOpenAIError(res, error.status, error.code.toLowerCase(), error.message); return }
            throw error
          }
        }
        try {
          await rememberChatBinding(chatKey, target)
        } catch (error) {
          if (!res.destroyed) writeOpenAIError(res, 503, 'upstream_unavailable', safeMessage(error))
          return
        }
        if (conversation) {
          const { context: _context, ...cursor } = conversation
          conversation = cursor
          if (chatKey) conversations.set(chatKey, selected.userId, cursor, conversationGeneration)
        }
        const updateConversation = (payload: unknown, task?: AsyncTask): void => {
          if (task?.delegated) return
          const updated = conversationMetadata(conversation, payload, task !== undefined, requestMode)
          if (!updated?.conversationId) return
          if (conversation && JSON.stringify(conversation) === JSON.stringify(updated)) return
          conversation = updated
          if (chatKey) conversations.set(chatKey, selected.userId, updated, conversationGeneration)
        }

        let tasks = new Map<string, AsyncTask>()
        let state = newBlockState()
        let questionAsked = false
        let questionText = ''
        let accepted = false
        let receivedAcceptance = false
        let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined
        let taskInterrupted = false
        let taskLocalCalls: TaskToolCall[] = []
        const readStream = async (response: Response, task?: AsyncTask): Promise<boolean> => {
          if ([401, 403, 429].includes(response.status)) {
            options.onAccountFailure?.(selected, response.status === 429 ? 'rate_limit' : 'authentication', response.headers.get('retry-after'))
          }
          const parser = new DoubaoFrameParser(MAX_RESPONSE_BYTES)
          if (task) {
            state.reply.startAnswer()
            state.reply = new ReplyText(task.delegated ? undefined : state.reply)
          }
          let ended = false
          let stopBuffer = ''
          const emitText = (text: string, reasoning: string): boolean => {
            if (task?.delegated) { emit('', text + reasoning); return false }
            if (parseTools) { emit(text, reasoning); return false }
            if (!stopSequences.length) { emit(text, reasoning); return false }
            if (!text) { if (reasoning) emit('', reasoning); return false }
            const candidate = stopBuffer + text
            const boundary = stopBoundary(candidate, stopSequences)
            const visible = candidate.slice(0, boundary.end)
            stopBuffer = boundary.matched ? '' : candidate.slice(boundary.end)
            if (visible || reasoning) emit(visible, reasoning)
            if (!boundary.matched) return false
            stopReached = true
            hasAnswer = true
            taskResponderAbort?.abort()
            return true
          }
          const consume = (chunk: string, final = false): void => {
            for (const frame of parser.push(chunk, final)) {
              if (frame.event === 'SSE_ACK' || frame.event === 'STREAM_MSG_NOTIFY' || frame.event === 'FULL_MSG_NOTIFY') {
                try {
                  const payload = frame.data ? JSON.parse(frame.data) : undefined
                  if (frame.event === 'SSE_ACK') receivedAcceptance = true
                  if (payload && typeof payload === 'object') updateConversation(payload, task)
                } catch { /* contentFromFrame reports invalid payloads. */ }
              }
              const result = contentFromFrame(frame, state, tasks, task !== undefined)
              if (tasks.size && requestMode === 'chat' && input.tools.length) {
                throw new TaskLocalCommandError('豆包启动了云端工作任务，请重试并要求模型使用本机工具。')
              }
              if (emitText(result.text, result.reasoning)) { ended = true; return }
              if (result.question) {
                let visibleQuestion = result.question
                if (stopSequences.length) {
                  const previousBuffer = stopBuffer
                  const separator = !parseTools && hasAnswer ? '\n\n' : ''
                  const candidate = previousBuffer + separator + result.question
                  const boundary = stopBoundary(candidate, stopSequences)
                  const previousLength = Math.min(previousBuffer.length, boundary.end)
                  if (previousLength) emit(previousBuffer.slice(0, previousLength), '')
                  visibleQuestion = candidate.slice(previousBuffer.length, boundary.end)
                  stopBuffer = boundary.matched ? '' : candidate.slice(boundary.end)
                  if (!boundary.matched && stopBuffer) {
                    visibleQuestion += stopBuffer
                    stopBuffer = ''
                  }
                  if (boundary.matched) {
                    stopReached = true
                    hasAnswer = true
                    taskResponderAbort?.abort()
                  }
                } else if (!parseTools && hasAnswer) {
                  visibleQuestion = '\n\n' + visibleQuestion
                }
                questionAsked = true
                tasks.clear()
                questionText = visibleQuestion
                hasAnswer = true
                if (stream && visibleQuestion) sendVisible(questionText)
                if (stopReached) { ended = true; return }
              }
              if (result.ended) { ended = true; return }
            }
          }
          const reader = response.body?.getReader()
          if (!reader) throw new Error('豆包工作请求没有返回响应流。')
          activeReader = reader
          const decoder = new TextDecoder()
          let totalBytes = 0
          let complete = false
          let streaming = false
          let detail = ''
          try {
            while (!taskInterrupted) {
              const { value, done } = await reader.read()
              if (taskInterrupted) break
              if (value) totalBytes += value.byteLength
              if (totalBytes > MAX_RESPONSE_BYTES) throw new Error('豆包响应超过 8 MiB。')
              const chunk = decoder.decode(value, { stream: !done })
              if (!streaming && !detail) {
                const first = chunk.trimStart()
                if (!first && !done) continue
                streaming = response.status === 200 && !first.startsWith('{')
              }
              if (!streaming) detail += chunk
              else consume(chunk)
              if (ended) break
              if (done) {
                complete = true
                const tail = decoder.decode()
              if (streaming && tail) consume(tail)
                else if (!streaming) detail += tail
                break
              }
            }
          } finally {
            activeReader = undefined
            if (!complete) await reader.cancel().catch(() => {})
            reader.releaseLock()
          }
          if (taskInterrupted) return true
          if (!streaming) {
            if (textHasExplicitRisk(detail)) throw restrictedRequest()
            const code = upstreamErrorCode(detail)
            if (code === 710020202) throw new Error('豆包会话已失效（上游错误码 710020202）。')
            if (code === 710020702) throw rejectedWorkRequest()
            if (response.status === 200) throw new Error(detail ? '豆包工作请求返回了非流式响应。' : '豆包工作请求没有返回有效内容。')
            const message = '豆包工作请求未成功。'
            if (accepted) throw new Error(message)
            writeOpenAIError(res, response.status >= 400 ? response.status : 502, 'upstream_error', message)
            return false
          }
          if (!ended && !stopReached) consume('', true)
          if (!stopReached && stopBuffer) { emit(stopBuffer, ''); stopBuffer = '' }
          if (!ended) throw new Error('豆包工作流提前结束，未收到完整回复。')
          return true
        }
        let retriedFresh = false
        let toolCorrectionUsed = false
        let correctionRound = false
        for (;;) {
          try {
            attemptOutput = false
            receivedAcceptance = false
            taskResponderAbort?.abort()
            if (taskResponderPromise) await taskResponderPromise
            taskResponderPromise = undefined
            taskInterrupted = false
            taskStreamDone = false
            taskLocalCalls = []
            const body = chatBody(requestInput, model, targetLimits, level, conversation, clearContext, uploadedImages,
              requestMode, taskWorkspace, selected.query.device_id, selected.query.aid)
            const response = await chatResponse(selected, CHAT_PATH, body, bridgeAbort.signal)
            accepted = response.status === 200
            if (requestMode === 'task' && accepted) {
              const uniqueKey = record(body.option)?.unique_key
              if (typeof uniqueKey !== 'string' || !uniqueKey) throw new Error('豆包本机任务缺少会话握手标识。')
              taskResponderAbort = new AbortController()
              const responderSignal = AbortSignal.any([bridgeAbort.signal, taskResponderAbort.signal])
              taskResponderPromise = taskLocalResponder(selected, uniqueKey, taskWorkspace!, input.tools, responderSignal, () => taskStreamDone, browserDirectory)
                .then(result => ({ result }), error => ({ error }))
              // agent_finished can arrive before the last SSE delta. Only an error
              // or a handoff to PI tools should wake a pending read early.
              void taskResponderPromise.then(outcome => {
                if ('error' in outcome || outcome.result?.error || outcome.result?.calls.length) {
                  taskInterrupted = true
                  void activeReader?.cancel().catch(() => {})
                }
              })
            }
            if (!await readStream(response)) return
            // Direct continuations carry the answer. Tasks they delegate report progress as reasoning.
            if (stopReached) {
              taskResponderAbort?.abort()
              taskStreamDone = true
            } else if (!taskInterrupted) {
              for (const [taskId, task] of tasks) {
                bridgeAbort.signal.throwIfAborted()
                const body = { task_id: taskId, seq_start: 0, append_scene: task.appendScene, ext: {} }
                const next = await chatResponse(selected, ASYNC_STREAM_PATH, body, bridgeAbort.signal)
                if (!await readStream(next, task)) return
                if (taskInterrupted) break
              }
            }
            taskStreamDone = true
            if (taskResponderPromise) {
              const outcome = await taskResponderPromise
              if (!stopReached) {
                if ('error' in outcome) throw outcome.error
                if (outcome.result?.error) throw new TaskLocalCommandError(outcome.result.error)
                if (outcome.result?.calls.length) {
                  taskLocalCalls = outcome.result.calls
                  hasAnswer = true
                }
              }
            }
            if (!hasAnswer) throw new Error('豆包工作没有返回有效内容。')
            let parsedTools: ParsedToolResult
            if (stopReached) {
              const visible = parseTools
                ? (questionAsked ? questionText : stream ? streamedText : parseToolCalls(answerText, input.tools).text)
                : answerText + (questionAsked ? questionText : '')
              parsedTools = { calls: [], text: visible, rejected: false, reason: '' }
            } else if (questionAsked) {
              // The cloud turn stopped for user input, so its tool fence is not a dispatch.
              const text = parseTools ? questionText : answerText + questionText
              parsedTools = { calls: [], text, rejected: false, reason: '' }
            } else if (taskLocalCalls.length || !parseTools || !answerText.includes(DOUBAO_TOOL_FENCE_LANGUAGE)) {
              parsedTools = { calls: taskLocalCalls, text: answerText, rejected: false, reason: '' }
            } else {
              parsedTools = parseToolCalls(answerText, input.tools)
            }
            if (!stopReached && parseTools && stopSequences.length && !questionAsked && !parsedTools.rejected) {
              const visible = truncateAtStop(parsedTools.text, stopSequences)
              if (visible !== parsedTools.text) {
                stopReached = true
                hasAnswer = true
                taskResponderAbort?.abort()
                parsedTools = { ...parsedTools, calls: [], text: visible }
              }
            }
            if (correctionRound && parsedTools.calls.length > 1) {
              parsedTools = { calls: [], text: parsedTools.text, rejected: true, reason: '纠正轮只允许输出一个工具调用。' }
            }
            if (parsedTools.rejected) {
              // A declaration that does not compile cannot be fixed by the model's arguments.
              if (!toolCorrectionUsed && !parsedTools.declarationInvalid) {
                toolCorrectionUsed = true
                correctionRound = true
                prompt = input.prompt + '\n\n上一轮工具调用未执行：' + parsedTools.reason
                  + ' 请严格遵守本轮完整 schema，修正工具调用后只输出一个已声明工具调用。'
                requestInput = { ...input, prompt, tools: input.tools }
                clearContext = conversation !== undefined
                assertPromptFitsContext(requestPromptText(requestInput, outputBudget), contextWindow)
                assertPromptFitsRequest(requestPromptText(requestInput, outputBudget))
                if (incremental) uploadedImages = await uploadImages(input.allImages)
                incremental = false
                tasks = new Map()
                state = newBlockState()
                questionAsked = false
                questionText = ''
                answerText = ''
                answerReasoning = ''
                hasAnswer = false
                accepted = false
                textBoundary = new StreamingToolTextBoundary()
                correctionVisible = ''
                replayPrefix = undefined
                replayOffset = 0
                replayMismatch = false
                continue
              }
              throw new Error(parsedTools.reason || '豆包返回了无效工具调用。')
            }
            if (stream && parseTools && !questionAsked) {
              const prefix = (correctionVisible ?? '') + textBoundary.finish()
              sendVisible(stopReached || parsedTools.text.startsWith(prefix) ? parsedTools.text : prefix)
            }
            const finalText = stream && parseTools ? streamedText : parsedTools.text
            if (conversation?.conversationId) {
              const toolCalls = parsedTools.calls.map(call => ({
                id: call.id,
                type: 'function',
                function: { name: call.name, arguments: call.arguments },
              }))
              const assistantMessage = {
                role: 'assistant',
                content: finalText,
                ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
              }
              const assistantLines = flattenMessages({ messages: [assistantMessage] }).hashLines
              const completedHashes = conversationMessageHashes([...input.hashLines, ...assistantLines], requestCookie)
              const completed: DoubaoConversation = {
                ...conversation, requestMode,
                ...(!stopReached && !toolCorrectionUsed && completedHashes.length <= MAX_CONVERSATION_MESSAGES
                  ? { context: { signature, messageHashes: completedHashes } }
                  : {}),
              }
              if (chatKey) conversations.set(chatKey, selected.userId, completed, conversationGeneration)
            }
            await conversations.flush()
            if (stream) {
              if (!res.destroyed) {
                if (parseTools) {
                  if (!res.headersSent) sendDelta({ role: 'assistant' })
                  if (parsedTools.calls.length) {
                    for (const [index, call] of parsedTools.calls.entries()) {
                      res.write(openAiEvent(completionId, created, model.id, { tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }] }))
                    }
                    res.end(openAiEvent(completionId, created, model.id, {}, 'tool_calls') + 'data: [DONE]\n\n')
                  } else {
                    res.end(openAiEvent(completionId, created, model.id, {}, 'stop') + 'data: [DONE]\n\n')
                  }
                } else {
                  res.write(openAiEvent(completionId, created, model.id, {}, 'stop')); res.end('data: [DONE]\n\n')
                }
              }
            } else {
              writeJson(res, 200, { id: completionId, object: 'chat.completion', created, model: model.id, choices: [{ index: 0, message: { role: 'assistant', content: finalText, ...(answerReasoning ? { reasoning_content: answerReasoning } : {}), ...(parsedTools.calls.length ? { tool_calls: parsedTools.calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) } : {}) }, finish_reason: parsedTools.calls.length ? 'tool_calls' : 'stop' }] })
            }
            break
          } catch (error) {
            const message = error instanceof Error ? safeMessage(error) : '豆包工作请求失败。'
            // A stale saved conversation is rejected before this attempt has
            // written anything. Drop the cursor once and resend the full turn
            // as a fresh thread; earlier attempts' text is replayed, not repeated.
            if (!retriedFresh && previous !== undefined && !attemptOutput && !hasAnswer && !res.destroyed
              && tasks.size === 0 && !receivedAcceptance && message.includes('710020202')) {
              if (requestPromptText(input, outputBudget).length > DOUBAO_PROMPT_MAX_CHARS) {
                writeOpenAIError(res, 413, 'request_too_long', `豆包工作单次请求文本超过 ${DOUBAO_PROMPT_MAX_CHARS} 个字符，请精简当前消息或工具定义后重试。`)
                break
              }
              try { uploadedImages = await uploadImages(input.allImages) }
              catch (uploadError) {
                if (uploadError instanceof ImageInputError) {
                  writeOpenAIError(res, uploadError.status, uploadError.code.toLowerCase(), uploadError.message)
                  break
                }
                throw uploadError
              }
              retriedFresh = true
              if (chatKey) conversations.clearConversation(chatKey, selected.userId, conversationGeneration)
              conversation = undefined
              const rebuildFullTranscript = incremental
              incremental = false
              clearContext = false
              if (rebuildFullTranscript) {
                prompt = input.prompt
                requestInput = { ...input }
              }
              tasks = new Map()
              state = newBlockState()
              questionAsked = false
              questionText = ''
              answerText = ''
              answerReasoning = ''
              hasAnswer = false
              accepted = false
              textBoundary = new StreamingToolTextBoundary()
              correctionVisible = correctionRound ? '' : undefined
              replayPrefix = streamedText
              replayOffset = 0
              replayMismatch = false
              continue
            }
            if (res.headersSent) {
              if (!res.destroyed) { res.write(`data: ${JSON.stringify({ error: { message, type: error instanceof TaskLocalCommandError ? 'invalid_request_error' : 'upstream_error' } })}\n\n`); res.end() }
            } else if (error instanceof DoubaoWorkRequestError) {
              writeOpenAIError(res, error.status, error.code.toLowerCase(), message)
            } else if (error instanceof TaskLocalCommandError) {
              writeOpenAIError(res, 400, 'invalid_request_error', message)
            } else if (accepted) {
              writeOpenAIError(res, 400, 'invalid_request_error', message)
            } else writeOpenAIError(res, 503, 'upstream_unavailable', message)
            break
          }
        }
      } finally {
        taskStreamDone = true
        taskResponderAbort?.abort()
        if (taskResponderPromise) await taskResponderPromise
        abortRequest()
        if (account) {
          const requests = activeRequests.get(account.userId)
          requests?.delete(bridgeAbort)
          if (requests?.size === 0) activeRequests.delete(account.userId)
        }
        if (account) await persistSessionIfChanged(account).catch(() => {})
        await conversations.flush().catch(() => {})
        if (taskWorkspace) await rm(taskWorkspace, { recursive: true, force: true }).catch(() => {})
      }
      return
    }
    writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${route}`)
  }

  const server = createLoopbackServer({ port: options.port, label: 'doubao work gateway', handle, logger: { warn: (...args) => options.logger?.warn?.(...args) } })
  return {
    ready: server.ready, baseUrl: server.baseUrl, port: server.port,
    status, refreshModels, refreshQuota, getDailyCheckin, restoreModels, setSession,
    async forgetConversationAccount(userId: string, saveAccounts?: () => void) {
      await conversations.forgetAccount(userId, saveAccounts)
      for (const [key, owner] of bindings) if (owner === userId) bindings.delete(key)
      for (const controller of activeRequests.get(userId) ?? []) controller.abort()
      activeRequests.delete(userId)
    },
    models: (requested?: DoubaoSession) => requested && requested !== session && requested.userId !== session?.userId
      ? options.chatAccounts?.(undefined, undefined, false)?.find(candidate => candidate.session === requested || candidate.session.userId === requested.userId)?.models ?? []
      : roster,
    modelsLoading: () => loading !== undefined,
    error: () => currentError() || options.chatAccounts?.(undefined, undefined, false)
      ?.map(row => catalogWarnings.get(row.session)).find(Boolean) || '',
    async close() {
      setSession()
      await server.close()
      await conversations.flush().catch(() => {})
    },
  }
}
