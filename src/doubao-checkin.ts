import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { accountInfoPageProgram, DOUBAO_ORIGIN as ORIGIN, doubaoAccountId, IDENTITY_PATH, launchDoubaoWorkPage, type DoubaoPageAutomation, type DoubaoSession } from './doubao-login'

const PAGE_URL = ORIGIN + '/pc/agent-explore?enter_method=fixed_entry'
export const CAMPAIGN_GROUP = 'pc_incentive_task_mvp_v3'
export const CAMPAIGN_PATH = '/alice/ug/campaign/v3/detail/'
const CLAIM_PATH = '/alice/ug/campaign/landing/checkin'
const PAGE_TIMEOUT_MS = 90_000
const PAGE_READY_TIMEOUT_MS = 20_000
const DOUBAO_DESKTOP_MARKER = 'SamanthaDoubao/2.38.18'
const CLIENT_HINTS_PAGE = 'chrome://version/'

export interface DoubaoCheckinState { status: 'pending' | 'already' | 'unavailable'; reward?: number; message?: string }
export interface DoubaoCheckinResult { status: 'success' | 'already' | 'unavailable'; reward?: number; message?: string }
interface DailyCheckinTask { checkedInToday: boolean; reward?: number; rewardFailed?: boolean }

const STATUS_PATH = '/biz/get_campaign/v3/status/'
const POLL_MS = 100
const PAGE_REQUEST_GRACE_MS = 1_000
const REQUEST_TIMEOUT_MS = 10_000
const BUTTON_READY_TIMEOUT_MS = 30_000
const MAX_JSON_BYTES = 2_000_000
const CHECKIN_UNAVAILABLE = '豆包官方页面未提供可用的签到入口，请在官方页面完成签到后再试。'
const UNAVAILABLE = '豆包暂未向此账号开放每日签到。'
const PAGE_CHANGED = '豆包活动页发生跳转，已停止签到。'
const PAGE_READY = "({ready:document.readyState!=='loading',ok:location.origin===" + JSON.stringify(ORIGIN) + "&&location.pathname==='/pc/agent-explore',wrong:location.href!=='about:blank'&&(location.origin!==" + JSON.stringify(ORIGIN) + "||location.pathname!=='/pc/agent-explore')})"

interface RequestRecord {
  kind: 'status' | 'activity' | 'claim'
  order: number
  responseOrder?: number
  httpStatus?: number
  payload?: Record<string, unknown>
  failed?: boolean
  postData?: string
}

function parseBody(body: unknown): Record<string, unknown> | undefined {
  if (typeof body !== 'string' || body.length > MAX_JSON_BYTES) return undefined
  try { return object(JSON.parse(body)) } catch { return undefined }
}

function requestPath(request: Record<string, unknown> | undefined): string | undefined {
  if (request?.method !== 'POST' || typeof request.url !== 'string') return
  try {
    const url = new URL(request.url)
    if (url.origin === ORIGIN) return url.pathname
  } catch { return undefined }
}

function activityProgram(url: URL): string {
  return `(async () => {
    if (location.origin !== ${JSON.stringify(ORIGIN)} || location.pathname !== '/pc/agent-explore') return { wrongOrigin: true }
    const response = await fetch(${JSON.stringify(url.href)}, {
      method: 'POST', credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(${REQUEST_TIMEOUT_MS}),
      headers: { 'content-type': 'application/json', 'agw-js-conv': 'str' },
      body: JSON.stringify({ campaign_group_code: ${JSON.stringify(CAMPAIGN_GROUP)} })
    })
    const text = await response.text()
    return { httpStatus: response.status, body: text.length <= ${MAX_JSON_BYTES} ? text : '' }
  })()`
}

export function buttonExpression(locate: boolean): string {
  return `(() => {
    if (location.origin !== ${JSON.stringify(ORIGIN)} || location.pathname !== '/pc/agent-explore') return { wrongOrigin: true }
    const available = [...document.querySelectorAll('button,[role=button]')].filter(button =>
      !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getClientRects().length &&
      getComputedStyle(button).visibility !== 'hidden' && getComputedStyle(button).display !== 'none')
    const daily = available.filter(button => button.closest('[data-reward-code="daily_signin"][data-reward-source="task_panel"]'))
    const buttons = daily.length ? daily : available.filter(button => ['签到', '立即签到'].includes(button.textContent?.replace(/\\s/g, '') ?? ''))
    if (buttons.length !== 1 || !${locate}) return { count: buttons.length }
    const button = buttons[0]
    button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const rect = button.getBoundingClientRect()
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !button.contains(document.elementFromPoint(x, y))) return { blocked: true }
    return { count: 1, x, y }
  })()`
}

class RewardFailed extends Error {
  readonly code = 'CHECKIN_REWARD_FAILED'
  constructor() { super('豆包签到奖励发放失败，请在官方页面查看。') }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function checkinAmount(value: unknown): number | undefined {
  if (typeof value === 'string' && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value.trim())) value = Number(value.replaceAll(',', ''))
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function parseDailyCheckin(payload: unknown): DailyCheckinTask | undefined {
  const data = object(object(payload)?.data)
  if (data?.hit_v3 === false) return undefined
  if (!data || !Array.isArray(data.tasks) || data.tasks.some(task => !object(task))) throw new Error('签到活动响应缺少有效任务列表。')
  if ((data.campaign_group_code ?? data.campaign_code) !== CAMPAIGN_GROUP) throw new Error('签到活动响应未确认当前活动。')
  const task = data.tasks.map(object).find(row => row?.campaign_code === 'daily_signin' || row?.task_kind === 'daily_signin')
  if (!task) return undefined
  const daily = object(task.daily_checkin)
  if ((task.campaign_group_code ?? CAMPAIGN_GROUP) !== CAMPAIGN_GROUP || typeof daily?.checked_in_today !== 'boolean') throw new Error('签到任务状态尚未确认。')
  const rewardInfo = object(daily.reward)
  let reward: number | undefined
  let rewardFailed = Number(daily.reward_status) === 4 || Number(rewardInfo?.reward_status) === 4
  for (const entry of Array.isArray(task.reward_summaries) ? task.reward_summaries : []) {
    const summary = object(entry)
    const amount = checkinAmount(summary?.reward_amount)
    if (amount !== undefined) reward = (reward ?? 0) + amount
    if (Number(summary?.reward_status) === 4) rewardFailed = true
  }
  reward = checkinAmount(reward ?? rewardInfo?.reward_amount)
  return { checkedInToday: daily.checked_in_today, ...(reward !== undefined ? { reward } : {}), rewardFailed }
}

function assertBusiness(payload: Record<string, unknown>, httpStatus: number, phase: 'identity' | 'activity' | 'claim' | 'verification'): void {
  const code = checkinAmount(payload.code ?? payload.error_code)
  const accountCode = phase === 'identity' ? checkinAmount(object(payload.data)?.error_code) : undefined
  if (code === 710022004 || accountCode === 710022004) throw new Error('豆包要求人机验证，请在官方页面完成验证后再试。')
  if (httpStatus === 401 || httpStatus === 403 || code === 710012001 || (accountCode && accountCode !== 200)) throw new Error('豆包登录已失效，请重新登录。')
  if (httpStatus === 429) throw new Error('豆包暂时限制了请求，请稍后再试。')
  if (httpStatus !== 200 || code !== 0 && code !== 200) {
    const label = { identity: '核验签到账号', activity: '读取签到活动', claim: '提交签到', verification: '确认签到结果' }[phase]
    const reason = code === undefined ? '缺少有效业务状态码' : `上游错误码 ${code}`
    throw new Error(`${label}失败（HTTP ${httpStatus}，${reason}）。请在豆包官方页面核对签到状态。`)
  }
}

async function evaluatePage(page: DoubaoPageAutomation, expression: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  signal.throwIfAborted()
  const result = await page.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, 12_000)
  signal.throwIfAborted()
  if (result.exceptionDetails) throw new Error('豆包官方活动页无法读取。')
  return object(object(result.result)?.value) ?? {}
}

async function waitForPage(page: DoubaoPageAutomation, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + PAGE_READY_TIMEOUT_MS
  for (;;) {
    signal.throwIfAborted()
    let wrongPage = false
    try {
      const state = await evaluatePage(page, PAGE_READY, signal)
      if (state.ready === true && state.ok === true) return true
      // A ready intermediate document can still navigate back to the activity.
      wrongPage = state.ready === true && state.wrong === true
    } catch (error) {
      // A navigation replaces the old execution context before the new document is ready.
      if (Date.now() >= deadline || signal.aborted || !(error instanceof Error)
        || !['豆包官方活动页无法读取。', '豆包官方浏览器请求失败。'].includes(error.message)) throw error
    }
    if (Date.now() >= deadline) {
      if (wrongPage) return false
      throw new Error('豆包活动页打开超时。')
    }
    await delay(POLL_MS, undefined, { signal })
  }
}

function sessionUrl(path: string, session: DoubaoSession): URL {
  const url = new URL(path, ORIGIN)
  for (const [key, value] of Object.entries(session.query)) url.searchParams.set(key, value)
  url.searchParams.set('web_tab_id', randomUUID())
  return url
}

async function run(session: DoubaoSession, expectedUserId: string, directory: string, claim: boolean, parentSignal?: AbortSignal, onClaimSubmitted?: () => void, onClaimAborted?: () => void): Promise<DoubaoCheckinState | DoubaoCheckinResult> {
  const timeout = AbortSignal.timeout(PAGE_TIMEOUT_MS)
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
  signal.throwIfAborted()
  const page = await launchDoubaoWorkPage(directory, session, signal)
  let armed = false, finished = false, sequence = 0
  let claimNetworkId: string | undefined, failure: Error | undefined
  const requests = new Map<string, RequestRecord>()
  const call = (method: string, params: Record<string, unknown>) => page.call(method, params)
  const check = () => {
    signal.throwIfAborted()
    if (failure) throw failure
  }
  const unconfirmed = () => new Error(claimNetworkId
    ? '尚未确认签到及奖励结果。请在豆包官方页面检查，勿重复提交。'
    : '无法确认豆包签到活动状态，请稍后重试。')
  const launchTask = (task: Promise<void>) => { void task.catch(() => { failure = unconfirmed() }) }
  let confirmedResult: DoubaoCheckinResult | undefined
  try {
    page.onEvent = frame => {
      if (finished || signal.aborted) return
      sequence++
      const params = frame.params ?? {}
      const requestId = typeof params.requestId === 'string' ? params.requestId : ''
      if (!requestId) return
      const request = object(params.request)
      if (frame.method === 'Fetch.requestPaused') {
        const block = async () => { await call('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }) }
        if (!armed || requestPath(request) !== CLAIM_PATH || typeof params.networkId !== 'string' || !params.networkId) {
          if (armed) failure = new Error('无法核对豆包官方签到请求，已停止领取。')
          launchTask(block())
          return
        }
        // Reserve the one click before looking up missing POST data or saving the submission.
        armed = false
        const networkId = params.networkId
        launchTask((async () => {
          // A cancelled or closed turn must never release the paused claim; a
          // barrier saved just before that point has to be retracted as well.
          const drop = async () => {
            try { onClaimAborted?.() } catch { /* best effort */ }
            try { await call('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }) } catch { /* browser closed */ }
          }
          const entry = requests.get(networkId)
          let body: unknown = request?.postData ?? entry?.postData
          if (body == null) body = await call('Network.getRequestPostData', { requestId: networkId }).then(result => result.postData, () => undefined)
          if (parseBody(body)?.scene !== CAMPAIGN_GROUP) {
            failure = new Error('无法核对豆包官方签到请求，已停止领取。')
            return block()
          }
          try { check() }
          catch {
            await drop()
            return
          }
          try { await onClaimSubmitted?.() }
          catch {
            failure = new Error('无法保存签到提交状态，已停止本次领取，请检查本机配置后重试。')
            await drop()
            return
          }
          if (finished || signal.aborted || failure) {
            await drop()
            return
          }
          claimNetworkId = networkId
          if (!entry) requests.set(networkId, { kind: 'claim', order: sequence })
          await call('Fetch.continueRequest', { requestId })
        })())
        return
      }
      if (frame.method === 'Network.requestWillBeSent') {
        const path = requestPath(request)
        if (path?.endsWith(STATUS_PATH)) requests.set(requestId, { kind: 'status', order: sequence })
        if (path === CAMPAIGN_PATH) {
          const group = parseBody(request?.postData)?.campaign_group_code
          if (group == null || group === CAMPAIGN_GROUP) requests.set(requestId, { kind: 'activity', order: sequence })
        }
        if (path === CLAIM_PATH && !requests.has(requestId)) {
          requests.set(requestId, { kind: 'claim', order: sequence, postData: typeof request?.postData === 'string' ? request.postData : undefined })
        }
        return
      }
      const entry = requests.get(requestId)
      if (!entry || entry.kind === 'claim' && requestId !== claimNetworkId) return
      if (frame.method === 'Network.responseReceived') {
        entry.httpStatus = checkinAmount(object(params.response)?.status)
        entry.responseOrder = sequence
      }
      if (frame.method === 'Network.loadingFailed') entry.failed = true
      if (frame.method !== 'Network.loadingFinished') return
      void call('Network.getResponseBody', { requestId }).then(response => {
        const body = response.base64Encoded && typeof response.body === 'string' ? Buffer.from(response.body, 'base64').toString('utf8') : response.body
        entry.payload = parseBody(body)
        if (!entry.payload) entry.failed = true
        if (entry.kind === 'activity') {
          const data = object(entry.payload?.data)
          const group = data?.campaign_group_code ?? data?.campaign_code
          if (group && group !== CAMPAIGN_GROUP) requests.delete(requestId)
        }
      }).catch(() => { entry.failed = true })
    }
    await page.call('Page.enable')
    await page.call('Runtime.enable')
    await page.call('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: MAX_JSON_BYTES, enableDurableMessages: true })
    await page.call('Fetch.enable', { patterns: [{ urlPattern: ORIGIN + CLAIM_PATH + '*', requestStage: 'Request' }] })
    // Client Hints require a secure Chromium page. The internal version page
    // supplies them before any request reaches Doubao.
    if ((await call('Page.navigate', { url: CLIENT_HINTS_PAGE })).errorText) {
      throw new Error('无法读取独立浏览器的客户端提示信息，请更新浏览器后再试。')
    }
    const browserIdentity = await evaluatePage(page, `(async () => {
      const data = navigator.userAgentData
      if (!data) return {}
      return {
        userAgent: navigator.userAgent,
        metadata: { brands: data.brands, mobile: data.mobile, platform: data.platform,
          ...await data.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64']) }
      }
    })()`, signal)
    const browserMetadata = object(browserIdentity.metadata)
    const metadata = browserMetadata ? {
      ...browserMetadata,
      brands: Array.isArray(browserMetadata.brands)
        ? browserMetadata.brands.filter(brand => object(brand)?.brand !== 'HeadlessChrome') : [],
      ...(Array.isArray(browserMetadata.fullVersionList) ? {
        fullVersionList: browserMetadata.fullVersionList.filter(brand => object(brand)?.brand !== 'HeadlessChrome'),
      } : {}),
    } : undefined
    if (typeof browserIdentity.userAgent !== 'string' || !metadata || !Array.isArray(metadata.brands) || !metadata.brands.length) {
      throw new Error('无法读取独立浏览器的客户端提示信息，请更新浏览器后再试。')
    }
    const savedMarker = session.userAgent.match(/\bSamantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/)?.[0]
    const userAgent = `${browserIdentity.userAgent.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, '').replace(/\bHeadlessChrome\//g, 'Chrome/')} ${savedMarker ?? DOUBAO_DESKTOP_MARKER}`
    await call('Emulation.setUserAgentOverride', { userAgent, acceptLanguage: 'zh-CN,zh;q=0.9', userAgentMetadata: metadata })
    requests.clear()
    if ((await call('Page.navigate', { url: PAGE_URL })).errorText || !await waitForPage(page, signal)) throw new Error(PAGE_CHANGED)
    const evaluate = (expression: string) => evaluatePage(page, expression, signal)
    const identity = async (): Promise<boolean> => {
      check()
      const value = await evaluate(`location.origin === ${JSON.stringify(ORIGIN)} && location.pathname === '/pc/agent-explore' ? ${accountInfoPageProgram(sessionUrl(IDENTITY_PATH, session))} : {wrongOrigin: true}`)
      if (value.wrongOrigin === true) return false
      assertBusiness({ ...value, code: value.code ?? value.error_code ?? 0 }, checkinAmount(value.status) ?? 0, 'identity')
      const actual = doubaoAccountId(value)
      if (!actual) throw new Error('无法确认豆包账号身份，请重新登录。')
      if (actual !== expectedUserId) throw new Error('豆包活动页账号与所选账号不一致，已停止签到。')
      return true
    }
    if (!await identity()) throw new Error(PAGE_CHANGED)
    const campaignUrl = sessionUrl(CAMPAIGN_PATH, session)
    const readActivity = async (after = 0): Promise<DailyCheckinTask | undefined> => {
      const phase = claimNetworkId ? 'verification' : 'activity'
      const parse = (payload: Record<string, unknown>, httpStatus?: number) => {
        assertBusiness(payload, httpStatus ?? 0, phase)
        let task: DailyCheckinTask | undefined
        try { task = parseDailyCheckin(payload) } catch { throw unconfirmed() }
        if (task?.rewardFailed) throw new RewardFailed()
        return task
      }
      // The page normally loads the detail on entry and refreshes it after a claim.
      const started = Date.now()
      for (;;) {
        check()
        const current = [...requests.values()].filter(entry => entry.order > after)
        const status = current.findLast(entry => entry.kind === 'status')
        if (status?.payload) {
          const code = status.payload.code ?? status.payload.error_code ?? 0
          assertBusiness({ code }, status.httpStatus ?? 0, phase)
          if (object(status.payload.data)?.hit_v3 === false) return undefined
        }
        const detail = current.findLast(entry => entry.kind === 'activity')
        if (detail?.payload) {
          const task = parse(detail.payload, detail.httpStatus)
          if (phase === 'activity' || task?.checkedInToday) return task
          break
        }
        const pending = detail ?? status
        if (pending?.failed && pending.httpStatus && pending.httpStatus !== 200) assertBusiness({}, pending.httpStatus, phase)
        const inFlight = pending && !pending.payload && !pending.failed
        if (Date.now() - started >= (inFlight ? REQUEST_TIMEOUT_MS : PAGE_REQUEST_GRACE_MS)) break
        await delay(POLL_MS, undefined, { signal })
      }
      const result = await evaluate(activityProgram(campaignUrl))
      if (result.wrongOrigin) throw new Error(PAGE_CHANGED)
      return parse(parseBody(result.body) ?? {}, checkinAmount(result.httpStatus))
    }
    let initial = await readActivity()
    let recovered = false
    let buttonDeadline = Date.now() + BUTTON_READY_TIMEOUT_MS
    for (;;) {
      check()
      if (!initial) return { status: 'unavailable', message: UNAVAILABLE }
      const points = initial.reward !== undefined ? { reward: initial.reward } : {}
      if (initial.checkedInToday) {
        confirmedResult = { status: 'already', ...points }
        return confirmedResult
      }
      if (!claim) return { status: 'pending', ...points }
      const candidate = await evaluate(buttonExpression(false))
      if (candidate.wrongOrigin) {
        if (recovered) throw new Error(PAGE_CHANGED)
        recovered = true
        const previousOrder = sequence
        const navigation = await call('Page.navigate', { url: PAGE_URL })
        if (navigation.errorText || !await waitForPage(page, signal) || !await identity()) throw new Error(PAGE_CHANGED)
        initial = await readActivity(previousOrder)
        buttonDeadline = Date.now() + BUTTON_READY_TIMEOUT_MS
        continue
      }
      if (candidate.count === 1) break
      if (candidate.count !== 0) throw new Error('无法唯一确认豆包官方签到按钮。' + CHECKIN_UNAVAILABLE)
      if (Date.now() >= buttonDeadline) throw new Error(CHECKIN_UNAVAILABLE)
      await delay(POLL_MS, undefined, { signal })
    }
    if (!await identity()) throw new Error(PAGE_CHANGED)
    const { count, x, y } = await evaluate(buttonExpression(true))
    if (count !== 1 || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('无法确认官方签到按钮的位置。' + CHECKIN_UNAVAILABLE)
    }
    check()
    armed = true
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    check()
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    check()
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    const deadline = Date.now() + REQUEST_TIMEOUT_MS
    let claimEntry: RequestRecord | undefined
    for (;;) {
      check()
      claimEntry = claimNetworkId ? requests.get(claimNetworkId) : undefined
      if (claimEntry?.payload) break
      if (claimEntry?.failed) {
        if (claimEntry.httpStatus && claimEntry.httpStatus !== 200) assertBusiness({}, claimEntry.httpStatus, 'claim')
        throw unconfirmed()
      }
      if (Date.now() >= deadline) {
        if (claimNetworkId) throw unconfirmed()
        throw new Error('点击后官网未发起签到。' + CHECKIN_UNAVAILABLE)
      }
      await delay(POLL_MS, undefined, { signal })
    }
    assertBusiness(claimEntry.payload, claimEntry.httpStatus ?? 0, 'claim')
    const data = object(claimEntry.payload.data)
    const status = checkinAmount(data?.reward_status)
    if (status === 4) throw new RewardFailed()
    if (status !== 3 || data?.checked_in !== true) throw unconfirmed()
    const confirmed = await readActivity(claimEntry.responseOrder ?? sequence)
    if (!confirmed?.checkedInToday || !await identity()) throw unconfirmed()
    const reward = checkinAmount(data.reward_amount) ?? confirmed.reward ?? initial.reward
    confirmedResult = { status: data.idempotent === true ? 'already' : 'success', ...(reward !== undefined ? { reward } : {}) }
    return confirmedResult
  } catch (error) {
    if (timeout.aborted) {
      if (claimNetworkId) throw unconfirmed()
      throw new Error('等待豆包签到页面超时，请检查网络后再试。')
    }
    if (error instanceof Error) throw error
    throw unconfirmed()
  } finally {
    finished = true
    page.onEvent = undefined
    try { await page.close() }
    catch {
      if (confirmedResult) {
        // The reward is already confirmed: keep that outcome and attach the
        // cleanup failure as a note instead of turning it into "unconfirmed".
        confirmedResult.message = '签到已确认，但临时浏览器数据未能清理。请在关闭 PI-Desktop 后删除插件数据目录 doubao-work 下的 login-browser-* 文件夹。'
      } else if (claimNetworkId) throw new Error('签到及奖励结果尚未确认，临时浏览器数据也未能清理。请先在豆包官方页面检查，勿重复提交。')
      else throw new Error('签到临时浏览器数据未能清理。')
    }
  }
}

export function readDoubaoWorkCheckin(session: DoubaoSession, expectedUserId: string, directory: string, signal?: AbortSignal): Promise<DoubaoCheckinState> {
  return run(session, expectedUserId, directory, false, signal) as Promise<DoubaoCheckinState>
}

export function claimDoubaoWorkCheckin(session: DoubaoSession, expectedUserId: string, directory: string, onClaimSubmitted?: () => void, signal?: AbortSignal, onClaimAborted?: () => void): Promise<DoubaoCheckinResult> {
  return run(session, expectedUserId, directory, true, signal, onClaimSubmitted, onClaimAborted) as Promise<DoubaoCheckinResult>
}
