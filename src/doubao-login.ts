import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { safeMessage } from './loopback'
import { MAX_RESPONSE_BYTES } from './doubao-sse'
import { readDoubaoModelCatalog, type DoubaoModelCatalogEntry } from './doubao-types'
import type { DoubaoQuota } from './doubao-work'

export const DOUBAO_ORIGIN = 'https://www.doubao.com'
export const IDENTITY_PATH = '/passport/account/info/v2/'
const LOGIN_URL = DOUBAO_ORIGIN + '/chat/'
const SESSION_FILE = 'doubao-work-session.json'
const ACCOUNTS_FILE = 'doubao-work-accounts.json'
const KEY_FILE = 'doubao-work-session.key'

export interface DoubaoSession {
  userId: string
  name: string
  cookie: string
  userAgent: string
  referer: string
  secChUa?: string
  query: Record<string, string>
  capturedAt: string
}

export function doubaoAccountId(payload: Record<string, unknown>): string | undefined {
  const data = payload?.data as Record<string, unknown> | undefined
  if (!data) return
  const codes = [payload.code, payload.error_code, data.error_code]
  if (codes.some(code => code != null && code !== 0 && code !== '0' && code !== 200 && code !== '200')) return
  const id = data.user_id_str ?? data.user_id ?? data.uid
  if (typeof id === 'string') return id || undefined
  if (typeof id === 'number' && Number.isSafeInteger(id)) return String(id)
}

export function doubaoIdentity(payload: Record<string, unknown>): Pick<DoubaoSession, 'userId' | 'name'> | undefined {
  const userId = doubaoAccountId(payload)
  if (!userId) return
  const data = payload.data as Record<string, unknown>
  // The user id is the identity; an account can have an empty display name.
  const name = [data.name, data.nickname].find((value): value is string => typeof value === 'string' && value.trim() !== '')
  return { userId, name: (name ?? '豆包工作账号').trim().slice(0, 100) }
}

export interface SavedDoubaoAccount {
  id: string
  label: string
  createdAt: string
  session: DoubaoSession
  selection?: Record<string, unknown>
  /** Advances whenever the account's model selection or catalog changes. */
  selectionRevision?: number
  modelCatalog?: DoubaoModelCatalogEntry[]
  quota?: DoubaoQuota
  checkin?: { day: string; checkedAt?: string; status?: 'pending' | 'already' | 'success' | 'unavailable' | 'error'; active: boolean; todayCheckedIn: boolean; submitted?: boolean; dailyCredit?: number; todayCredit?: number; code?: string; message?: string }
}

export interface DoubaoAccountState {
  accounts: SavedDoubaoAccount[]
  activeAccountId: string | null
  automatic?: boolean
}

type BrowserStatus = { state: 'idle' | 'starting' | 'waiting' | 'success' | 'cancelled' | 'error'; message: string; accountName?: string }
type Target = { targetId?: string; type?: string; url?: string; webSocketDebuggerUrl?: string }
export type DoubaoBrowserEvent = { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } }
type Message = DoubaoBrowserEvent
type DoubaoBrowserSnapshot = Omit<DoubaoSession, 'userId' | 'name'>
export class BrowserProfileCleanupError extends Error {}
const VOLATILE_QUERY = new Set(['mstoken', 'ms_token', 'a_bogus', 'x-bogus', '_signature', 'web_tab_id', 'local_conversation_id', 'conversation_id', 'request_id'])
interface BrowserFetchResult { response: Response; cookie: string }
interface LoginBrowser { fetch(url: string, init: RequestInit, signal: AbortSignal): Promise<BrowserFetchResult>; close(): Promise<void> }
interface DoubaoLoginBrowser extends LoginBrowser {
  snapshot(signal: AbortSignal): Promise<DoubaoBrowserSnapshot | undefined>
  verify(signal: AbortSignal): Promise<Pick<DoubaoSession, 'userId' | 'name'> | undefined>
  focus(): Promise<void>
  progress(): string
  automation(): DoubaoPageAutomation
}

export interface DoubaoPageAutomation {
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>
  onEvent?: (message: DoubaoBrowserEvent) => void
  close(): Promise<void>
}

class CdpConnection {
  private sequence = 0
  private pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout }>()
  onEvent?: (message: Message) => void
  constructor(readonly socket: WebSocket) {
    socket.on('message', (data, isBinary) => {
      if (isBinary) return
      let message: Message
      try { message = JSON.parse(data.toString()) as Message } catch { return }
      if (message.id !== undefined) {
        const request = this.pending.get(message.id)
        if (!request) return
        clearTimeout(request.timer)
        this.pending.delete(message.id)
        if (message.error) request.reject(new Error('豆包官方浏览器请求失败。'))
        else request.resolve(message.result || {})
      } else this.onEvent?.(message)
    })
    socket.on('close', () => this.rejectPending())
    socket.on('error', () => this.rejectPending())
  }
  static async connect(url: string, signal: AbortSignal): Promise<CdpConnection> {
    signal.throwIfAborted()
    const socket = new WebSocket(url, { handshakeTimeout: 8000, perMessageDeflate: false })
    const connection = new CdpConnection(socket)
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => finish(new Error('连接豆包登录浏览器超时。')), 8000)
      const abort = () => finish(new Error('豆包登录浏览器连接已取消。'))
      const opened = () => finish()
      const failed = () => finish(new Error('无法连接豆包登录浏览器。'))
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        socket.off('open', opened)
        socket.off('error', failed)
        if (error) { socket.terminate(); reject(error) } else resolve()
      }
      socket.once('open', opened)
      socket.once('error', failed)
      signal.addEventListener('abort', abort, { once: true })
    })
    return connection
  }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('豆包登录浏览器响应超时。')) }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new Error('豆包登录浏览器请求未能发出。')) }
    })
  }
  close(): void { this.socket.close() }
  private rejectPending(): void {
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('豆包登录浏览器已关闭，请重新添加账号。')) }
    this.pending.clear()
  }
}

function browserCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const configured = env.DOUBAO_BROWSER_PATH?.trim().replace(/^"|"$/g, '')
  const explicit = configured && (platform === 'win32' ? win32.isAbsolute(configured) : configured.startsWith('/')) ? [configured] : []
  if (platform === 'win32') {
    const windowsEnv = Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]))
    const systemDrive = win32.parse(windowsEnv.systemroot ?? windowsEnv.windir ?? home).root
    const roots = [windowsEnv.localappdata ?? win32.join(home, 'AppData', 'Local'), windowsEnv.programfiles, windowsEnv['programfiles(x86)'], windowsEnv.programw6432, win32.join(systemDrive, 'Program Files'), win32.join(systemDrive, 'Program Files (x86)')].filter((value): value is string => Boolean(value))
    const installed = roots.flatMap(root => [
      win32.join(root, 'Google/Chrome/Application/chrome.exe'),
      win32.join(root, 'Microsoft/Edge/Application/msedge.exe'),
      win32.join(root, 'Chromium/Application/chrome.exe'),
      win32.join(root, 'BraveSoftware/Brave-Browser/Application/brave.exe'),
    ])
    const preferred = windowsDefaultBrowser()
    const candidates = [...new Set([...explicit, ...(preferred ? [preferred] : []), ...installed])]
    if (candidates.some(existsSync)) return candidates
    return [...new Set([...candidates, ...['chrome.exe', 'msedge.exe', 'brave.exe'].flatMap(name => windowsAppPaths(name, windowsEnv))])]
  }
  if (platform === 'darwin') {
    const preferred = macDefaultBrowser()
    return [...new Set([...explicit, ...(preferred ? [preferred] : []), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')])]
  }
  const preferred = linuxDefaultBrowser(env, home)
  const pathCandidates = (env.PATH || '').split(delimiter).flatMap(root => ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'].map(name => join(root, name)))
  return [...new Set([...explicit, ...(preferred ? [preferred] : []), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge', ...pathCandidates])]
}

function macDefaultBrowser(): string | undefined {
  try {
    const script = 'ObjC.import("AppKit"); var url=$.NSURL.URLWithString("https://www.doubao.com"); var app=$.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url); ObjC.unwrap(app.path)'
    const application = execFileSync('osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (!application.endsWith('.app')) return undefined
    const executable = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', join(application, 'Contents/Info.plist')], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (!/^(?:Google Chrome|Microsoft Edge|Chromium|Brave Browser|Vivaldi|Opera|Arc)$/i.test(executable)) return undefined
    const path = join(application, 'Contents/MacOS', executable)
    return existsSync(path) ? path : undefined
  } catch { return undefined }
}

function linuxDefaultBrowser(env: NodeJS.ProcessEnv, home: string): string | undefined {
  try {
    const desktopId = execFileSync('xdg-settings', ['get', 'default-web-browser'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (!/^[a-z0-9_.-]+\.desktop$/i.test(desktopId)) return undefined
    const dataRoots = [env.XDG_DATA_HOME ?? join(home, '.local/share'), ...(env.XDG_DATA_DIRS ?? '/usr/local/share:/usr/share').split(delimiter)]
    const desktopFile = dataRoots.map(root => join(root, 'applications', desktopId)).find(existsSync)
    if (!desktopFile) return undefined
    const contents = readFileSync(desktopFile, 'utf8')
    const command = contents.match(/^Exec=(?:"((?:\\.|[^"])*)"|(\S+))/m)
    const executable = (command?.[1] ?? command?.[2] ?? '').replace(/\\([\\"])/g, '$1')
    if (!/^(?:chrome|google-chrome(?:-stable)?|chromium(?:-browser)?|microsoft-edge(?:-stable)?|msedge|brave-browser|vivaldi|opera|arc)$/i.test(basename(executable))) return undefined
    const candidates = isAbsolute(executable) ? [executable] : (env.PATH ?? '').split(delimiter).map(root => join(root, executable))
    return candidates.find(existsSync)
  } catch { return undefined }
}

function windowsBrowserCommand(key: string, allowed: RegExp): string | undefined {
  try {
    const command = execFileSync('reg.exe', ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const executable = command.match(/REG_(?:EXPAND_)?SZ\s+"([^"]+\.exe)"/i)?.[1]
    return executable && win32.isAbsolute(executable) && allowed.test(executable) && existsSync(executable) ? executable : undefined
  } catch { return undefined }
}

const CHECKIN_BROWSER_CACHE_MS = 30_000
let checkinBrowserCache: { checkedAt: number; supported: boolean } | undefined

export function doubaoCheckinSupported(): boolean {
  const now = Date.now()
  if (checkinBrowserCache && now < checkinBrowserCache.checkedAt + CHECKIN_BROWSER_CACHE_MS) {
    return checkinBrowserCache.supported
  }
  const supported = browserCandidates().some(existsSync)
  checkinBrowserCache = { checkedAt: now, supported }
  return supported
}

function windowsDefaultBrowser(): string | undefined {
  try {
    const choice = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', '/v', 'ProgId'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const progId = choice.match(/ProgId\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim()
    if (!progId || !/^[a-z0-9_.-]+$/i.test(progId)) return undefined
    return windowsBrowserCommand(`HKCR\\${progId}\\shell\\open\\command`, /\\(?:chrome|msedge|chromium|brave)\.exe$/i)
  } catch { return undefined }
}

function windowsAppPaths(name: string, env: NodeJS.ProcessEnv): string[] {
  const keys = [
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
    `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
    `HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
  ]
  return keys.flatMap(key => {
    try {
      const output = execFileSync('reg.exe', ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      const value = output.match(/REG_(?:EXPAND_)?SZ\s+(.+)\s*$/im)?.[1]?.trim().replace(/^"|"$/g, '')
      return value ? [value.replace(/%([^%]+)%/g, (match, variable: string) => env[variable.toLowerCase()] ?? match)] : []
    } catch { return [] }
  })
}

function saveEncryptedJson(directory: string, fileName: string, value: unknown): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const keyPath = join(directory, KEY_FILE)
  let key: Buffer | undefined
  try { key = readFileSync(keyPath) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!key) {
    key = randomBytes(32)
    writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 })
  }
  if (key.length !== 32) throw new Error('已保存的豆包账号密钥格式无效。')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  const record = JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: encrypted.toString('base64') })
  const target = join(directory, fileName)
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, record, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function saveDoubaoAccounts(directory: string, state: DoubaoAccountState): void {
  saveEncryptedJson(directory, ACCOUNTS_FILE, { version: 1, ...state })
  try { rmSync(join(directory, SESSION_FILE), { force: true }) } catch {}
}

export function readDoubaoAccounts(directory: string): DoubaoAccountState {
  let record: { iv: string; tag: string; data: string }
  try { record = JSON.parse(readFileSync(join(directory, ACCOUNTS_FILE), 'utf8')) as typeof record }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('已保存的豆包账号无法读取。')
    const session = readDoubaoSession(directory)
    if (!session) return { accounts: [], activeAccountId: null }
    const id = 'legacy-' + createHash('sha256').update(session.userId).digest('hex').slice(0, 24)
    return { accounts: [{ id, label: session.name || '豆包工作账号', createdAt: session.capturedAt, session }], activeAccountId: id }
  }
  let key: Buffer
  try { key = readFileSync(join(directory, KEY_FILE)) }
  catch { throw new Error('已保存的豆包账号密钥无法读取。') }
  if (key.length !== 32 || typeof record.iv !== 'string' || typeof record.tag !== 'string' || typeof record.data !== 'string') {
    throw new Error('已保存的豆包账号格式无效。')
  }
  let value: unknown
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
    value = JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.data, 'base64')), decipher.final()]).toString('utf8'))
  } catch { throw new Error('已保存的豆包账号无法解密。') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('已保存的豆包账号格式无效。')
  const saved = value as { version?: unknown; accounts?: unknown; activeAccountId?: unknown; automatic?: unknown }
  if (saved.version !== 1 || !Array.isArray(saved.accounts)) throw new Error('已保存的豆包账号格式无效。')
  const accounts = saved.accounts.map((entry): SavedDoubaoAccount => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('已保存的豆包账号格式无效。')
    const row = entry as Record<string, unknown>
    const session = row.session
    if (typeof row.id !== 'string' || row.id === '' || typeof row.label !== 'string' || typeof row.createdAt !== 'string'
      || !session || typeof session !== 'object' || Array.isArray(session)) throw new Error('已保存的豆包账号格式无效。')
    const credentials = session as Record<string, unknown>
    if (typeof credentials.userId !== 'string' || typeof credentials.name !== 'string' || typeof credentials.cookie !== 'string'
      || typeof credentials.userAgent !== 'string' || typeof credentials.referer !== 'string'
      || !credentials.query || typeof credentials.query !== 'object' || Array.isArray(credentials.query)
      || typeof credentials.capturedAt !== 'string') throw new Error('已保存的豆包账号格式无效。')
    const selection = row.selection && typeof row.selection === 'object' && !Array.isArray(row.selection)
      ? row.selection as Record<string, unknown> : undefined
    const selectionRevision = typeof row.selectionRevision === 'number' && Number.isSafeInteger(row.selectionRevision) && row.selectionRevision >= 0
      ? row.selectionRevision : undefined
    const modelCatalog = readDoubaoModelCatalog(row.modelCatalog, selection)
    const quota = row.quota && typeof row.quota === 'object' && !Array.isArray(row.quota) ? row.quota as SavedDoubaoAccount['quota'] : undefined
    const checkin = row.checkin && typeof row.checkin === 'object' && !Array.isArray(row.checkin) ? row.checkin as SavedDoubaoAccount['checkin'] : undefined
    return { id: row.id, label: row.label, createdAt: row.createdAt, session: session as DoubaoSession, ...(selection ? { selection } : {}), ...(selectionRevision !== undefined ? { selectionRevision } : {}), ...(modelCatalog ? { modelCatalog } : {}), ...(quota ? { quota } : {}), ...(checkin ? { checkin } : {}) }
  })
  const activeAccountId = typeof saved.activeAccountId === 'string'
    && accounts.some(account => account.id === saved.activeAccountId) ? saved.activeAccountId : null
  return { accounts, activeAccountId, ...(saved.automatic === true ? { automatic: true } : {}) }
}

export function readDoubaoSession(directory: string): DoubaoSession | undefined {
  let record: { iv: string; tag: string; data: string }
  try { record = JSON.parse(readFileSync(join(directory, SESSION_FILE), 'utf8')) as typeof record }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined; throw new Error('已保存的豆包登录信息无法读取。') }
  let key: Buffer
  try { key = readFileSync(join(directory, KEY_FILE)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw new Error('已保存的豆包登录密钥无法读取。') }
  if (key.length !== 32 || !record || typeof record.iv !== 'string' || typeof record.tag !== 'string' || typeof record.data !== 'string') return undefined
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.data, 'base64')), decipher.final()]).toString('utf8')) as DoubaoSession
  } catch { return undefined }
}

const PASSPORT_AID = '497858'
const WORK_QUERY = { aid: PASSPORT_AID, device_platform: 'web', web_platform: 'browser', samantha_web: '1' }
const ACCOUNT_INFO_URL = new URL(IDENTITY_PATH, DOUBAO_ORIGIN)
ACCOUNT_INFO_URL.search = new URLSearchParams({ ...WORK_QUERY, account_sdk_source: 'web', sdk_version: '2.2.5' }).toString()

export function accountInfoPageProgram(url: URL): string {
  return `(async()=>{
    if (location.origin !== ${JSON.stringify(DOUBAO_ORIGIN)}) return {};
    const response = await fetch(${JSON.stringify(url.href)}, {credentials:'include', redirect:'error'});
    const payload = await response.json();
    const data = payload?.data;
    return {status:response.status, code:payload?.code, error_code:payload?.error_code, data:{
      error_code:data?.error_code, user_id:data?.user_id_str??data?.user_id??data?.uid,
      name:data?.name, nickname:data?.nickname
    }};
  })()`
}

function browserRequestProgram(url: string, method: string, headers: Record<string, string>, body?: string): string {
  const init = { method, headers, body, credentials: 'include', redirect: 'error' }
  return `(async () => {
    if (location.origin !== ${JSON.stringify(DOUBAO_ORIGIN)}) return {};
    const response = await fetch(${JSON.stringify(url)}, ${JSON.stringify(init)});
    const result = {
      status: response.status, contentType: response.headers.get('content-type') || '',
      token: response.headers.get('x-ms-token') || '', body: ''
    };
    if (!response.body) return result;
    const reader = response.body.getReader();
    const decoder = new TextDecoder(), parts = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > ${MAX_RESPONSE_BYTES}) return { tooLarge: true };
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
      result.body = parts.join('');
      return result;
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  })()`
}

function workQueryPageProgram(): string {
  return `(async()=>{
    if(location.origin!=='https://www.doubao.com')return {wrongOrigin:true};
    const url=new URL('/alice/user/launch',location.origin);
    url.search=new URLSearchParams(${JSON.stringify(WORK_QUERY)}).toString();
    try{
      const response=await fetch(url,{credentials:'include',redirect:'error'});
      if(!response.ok)return {httpStatus:response.status};
      const payload=await response.json();
      const data=payload&&typeof payload==='object'&&!Array.isArray(payload)?payload.data:undefined;
      const config=data&&typeof data==='object'&&!Array.isArray(data)?data.config:undefined;
      const webId=config&&typeof config==='object'?config.web_id??config.device_id:data?.web_id??payload?.web_id;
      return {webId:typeof webId==='string'||typeof webId==='number'?String(webId):undefined};
    }catch{return {networkError:true}}
  })()`
}
export class DoubaoBrowserLogin {
  private current: BrowserStatus = { state: 'idle', message: '' }
  private controller?: AbortController
  private browser?: DoubaoLoginBrowser
  private task?: Promise<void>
  private generation = 0
  constructor(private readonly directory: string, private readonly onSession: (session: DoubaoSession) => void) {}
  status(): BrowserStatus { return { ...this.current } }
  async start(): Promise<BrowserStatus> {
    if (this.current.state === 'starting' || this.current.state === 'waiting') {
      await this.browser?.focus().catch(() => {})
      return this.status()
    }
    const generation = ++this.generation
    const controller = new AbortController()
    this.controller = controller
    this.current = { state: 'starting', message: '正在启动豆包官方登录页…' }
    this.task = this.run(controller, generation)
    return this.status()
  }
  async cancel(): Promise<BrowserStatus> {
    const controller = this.controller
    const task = this.task
    if (this.current.state === 'starting' || this.current.state === 'waiting') this.current = { state: 'cancelled', message: '已取消豆包登录。' }
    controller?.abort()
    this.browser = undefined
    this.generation += 1
    this.controller = undefined
    await task?.catch(() => {})
    if (this.task === task) this.task = undefined
    return this.status()
  }
  private setStatus(status: BrowserStatus, generation: number): void {
    if (generation === this.generation) this.current = status
  }
  private async run(controller: AbortController, generation: number): Promise<void> {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)])
    let browser: DoubaoLoginBrowser | undefined
    try {
      browser = await launchBrowser(this.directory, signal)
      signal.throwIfAborted()
      this.setStatus({ state: 'waiting', message: '请在豆包登录页选择当前可用的登录方式。' }, generation)
      this.browser = browser
      let session: DoubaoBrowserSnapshot | undefined
      while (!session) {
        signal.throwIfAborted()
        session = await browser.snapshot(signal)
        if (!session) {
          this.setStatus({ state: 'waiting', message: browser.progress() }, generation)
          await delay(1500, undefined, { signal })
        }
      }
      this.setStatus({ state: 'waiting', message: '已检测到登录，正在核验账号并读取工作模式信息…' }, generation)
      let savedSession: DoubaoSession | undefined
      while (!savedSession) {
        signal.throwIfAborted()
        const identity = await browser.verify(signal)
        if (!identity) {
          this.setStatus({ state: 'waiting', message: '请在豆包登录页完成页面验证，插件会自动重新核验。' }, generation)
          await delay(1500, undefined, { signal })
          continue
        }
        const confirmed = await browser.snapshot(signal)
        if (!confirmed) {
          this.setStatus({ state: 'waiting', message: browser.progress() }, generation)
          await delay(1500, undefined, { signal })
          continue
        }
        const loginCookies = (cookie: string): string => cookie.split(';').map(pair => pair.trim()).filter(pair => /^(?:sessionid(?:_ss)?|sid_guard|sid_tt|uid_tt(?:_ss)?)=/.test(pair)).sort().join(';')
        if (loginCookies(session.cookie) !== loginCookies(confirmed.cookie)) {
          session = confirmed
          continue
        }
        savedSession = { ...confirmed, ...identity }
      }
      await browser.close()
      browser = undefined
      signal.throwIfAborted()
      this.browser = undefined
      this.onSession(savedSession)
      this.setStatus({ state: 'success', message: '豆包工作账号已添加。', accountName: savedSession.name }, generation)
    } catch (error) {
      const cleanupFailure = error instanceof BrowserProfileCleanupError
      if (generation !== this.generation || controller.signal.aborted) {
        // Cancelling usually discards the run's error, but a profile that
        // could not be deleted still needs to be reported on this activation.
        if (cleanupFailure && this.generation === generation + 1) this.current = { state: 'error', message: safeMessage(error) }
        return
      }
      const message = cleanupFailure
        ? safeMessage(error)
        : signal.aborted ? '等待豆包登录超时，请重新添加账号。' : error instanceof Error ? safeMessage(error) : '豆包网页登录未完成。'
      this.setStatus({ state: 'error', message }, generation)
    } finally {
      if (browser) {
        try { await browser.close() }
        catch (error) {
          const message = error instanceof Error ? safeMessage(error) : '临时登录浏览器未能清理。'
          if (generation === this.generation && !controller.signal.aborted) {
            this.setStatus({ state: 'error', message }, generation)
          } else if (controller.signal.aborted && this.generation === generation + 1) {
            // Cancelling skips the run's status updates; a failed cleanup still
            // has to replace "cancelled" when cookies are left in the profile.
            this.current = { state: 'error', message }
          }
        }
      }
      if (generation === this.generation && this.controller === controller) {
        this.browser = undefined
        this.controller = undefined
        this.task = undefined
      }
    }
  }
}

async function launchBrowser(directory: string, signal: AbortSignal, initialSession?: DoubaoSession, headless = false, executable = browserCandidates().find(existsSync)): Promise<DoubaoLoginBrowser> {
  if (!executable) throw new Error('未检测到可用于豆包登录的 Chromium 浏览器。请安装 Chrome、Edge 或 Brave 后重试。')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const profile = mkdtempSync(join(directory, 'login-browser-'))
  const child = spawn(executable, [...(headless ? ['--headless=new', '--window-size=1280,900'] : []), '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--new-window', 'about:blank'], { stdio: 'ignore', windowsHide: headless, detached: false, shell: false })
  let exited = false
  let spawnError: Error | undefined
  child.once('exit', () => { exited = true })
  child.once('error', error => { spawnError = error })
  let cdp: CdpConnection | undefined
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    await cdp?.send('Browser.close').catch(() => {})
    cdp?.close()
    await terminate(child)
    await terminateProfileProcesses(profile)
    for (let attempt = 0; attempt < 10; attempt++) {
      try { rmSync(profile, { recursive: true, force: true }); return }
      catch { await delay(200) }
    }
    throw new BrowserProfileCleanupError('临时网页登录数据未能清理。请关闭 PI-Desktop 后删除插件数据目录 doubao-work 下的 login-browser-* 文件夹。')
  })()
  const abort = () => { void close().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    let endpoint = ''
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && !spawnError && !(exited && process.platform !== 'win32')) {
      signal.throwIfAborted()
      try {
        const [port, route] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/)
        if (/^[0-9]+$/.test(port || '') && /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(route || '')) { endpoint = `ws://127.0.0.1:${port}${route}`; break }
      } catch {}
      await delay(100, undefined, { signal })
    }
    if (!endpoint) throw new Error(spawnError ? '无法启动浏览器，请检查浏览器安装。' : '网页登录浏览器未能启动，请重新尝试。')
    cdp = await CdpConnection.connect(endpoint, signal)
    const targets = await cdp.send('Target.getTargets')
    const page = (Array.isArray(targets.targetInfos) ? targets.targetInfos : []).find((target: Target) => target.type === 'page' && target.url === 'about:blank') as Target | undefined
    if (!page?.targetId) throw new Error('未能建立豆包网页登录页面。')
    const attached = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    const sessionId = String(attached.sessionId || '')
    if (!sessionId) throw new Error('未能连接豆包网页登录页面。')
    await cdp.send('Network.enable', {}, sessionId)
    if (initialSession) {
      await cdp.send('Storage.setCookies', { cookies: initialSession.cookie.split(';').map(pair => {
        const at = pair.indexOf('=')
        const name = pair.slice(0, at).trim()
        // The activity page's sign-in checks run on other doubao.com hosts, so a
        // cookie scoped to www.doubao.com sends it through a login round trip.
        return { name, value: pair.slice(at + 1).trim(), domain: '.doubao.com', path: '/', secure: true, sameSite: 'Lax', httpOnly: !/(?:csrf|xsrf)/i.test(name) && /^(?:session|sid(?:_|$)|uid(?:_|$)|passport)/i.test(name) }
      }) })
    }
    const version = await cdp.send('Browser.getVersion')
    let userAgent = typeof version.userAgent === 'string' ? version.userAgent : ''
    let secChUa = ''
    let referer = LOGIN_URL
    let query: Record<string, string> = { ...WORK_QUERY }
    let needsWorkRequest = true
    let browserProgress = '请在豆包官方登录页选择当前可用的登录方式。'
    let workQueryRetryAt = 0
    let verifyRetryAt = 0
    cdp.onEvent = message => {
      if (message.method !== 'Network.requestWillBeSent') return
      const params = message.params || {}
      const request = params.request as { url?: string; headers?: Record<string, unknown> } | undefined
      if (!request?.url) return
      let url: URL
      try { url = new URL(request.url) } catch { return }
      if (url.origin !== DOUBAO_ORIGIN || !url.searchParams.has('aid')) return
      const next = Object.fromEntries([...url.searchParams].filter(([key, value]) => /^[a-zA-Z0-9_-]{1,80}$/.test(key) && !VOLATILE_QUERY.has(key.toLowerCase()) && !/(?:token|secret|password|cookie|authorization|signature)/i.test(key) && value.length <= 1024))
      if ((url.pathname.startsWith('/alice/') || url.pathname === '/chat/completion') && next.device_id) { query = { ...query, ...next }; needsWorkRequest = false }
      const headers = Object.fromEntries(Object.entries(request.headers || {}).map(([key, value]) => [key.toLowerCase(), value]))
      if (typeof headers['user-agent'] === 'string') userAgent = headers['user-agent'] as string
      if (typeof headers['sec-ch-ua'] === 'string') secChUa = headers['sec-ch-ua'] as string
      if (typeof headers.referer === 'string' && (headers.referer as string).startsWith('https://www.doubao.com/')) referer = headers.referer as string
      if (!needsWorkRequest) browserProgress = '已采集豆包网页登录参数，正在确认账号…'
    }
    const readCookies = async (): Promise<Map<string, string>> => {
      const result = await cdp!.send('Storage.getCookies')
      const rows = Array.isArray(result.cookies) ? result.cookies as Array<{ name?: unknown; value?: unknown; domain?: unknown; expires?: unknown }> : []
      const cookies = new Map<string, string>()
      rows.sort((a, b) => String(b.domain).length - String(a.domain).length)
      for (const row of rows) {
        const domain = typeof row.domain === 'string' ? row.domain.replace(/^\./, '') : ''
        if (!(domain === 'doubao.com' || domain === 'www.doubao.com') || typeof row.name !== 'string' || typeof row.value !== 'string' || (typeof row.expires === 'number' && row.expires > 0 && row.expires * 1000 < Date.now())) continue
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(row.name) || /[;\s\u0000-\u001f\u007f]/.test(row.value)) continue
        if (!cookies.has(row.name)) cookies.set(row.name, row.value)
      }
      return cookies
    }
    await cdp.send('Page.navigate', { url: LOGIN_URL }, sessionId)
    return {
      async snapshot(snapshotSignal: AbortSignal): Promise<DoubaoBrowserSnapshot | undefined> {
        snapshotSignal.throwIfAborted()
        let cookies = await readCookies()
        if (!cookies.get('sessionid') && !cookies.get('sessionid_ss')) return undefined
        if (needsWorkRequest || !query.device_id) {
          browserProgress = '已检测到登录，正在读取工作模式设备信息。'
          if (Date.now() >= workQueryRetryAt) {
            workQueryRetryAt = Date.now() + 5000
            const launched = await cdp!.send('Runtime.evaluate', { expression: workQueryPageProgram(), awaitPromise: true, returnByValue: true }, sessionId)
            const launch = (launched.result as { value?: { webId?: unknown } } | undefined)?.value
            cookies = await readCookies()
            const deviceId = String(launch?.webId ?? cookies.get('web_id') ?? cookies.get('device_id') ?? '')
            if (/^[1-9]\d{5,24}$/.test(deviceId)) {
              const ttwid = cookies.get('ttwid')
              const fingerprint = cookies.get('s_v_web_id')
              query = { ...WORK_QUERY, device_id: deviceId, web_id: deviceId, tea_uuid: cookies.get('tea_uuid') ?? deviceId, ...(ttwid ? { ttwid } : {}), ...(fingerprint ? { fp: fingerprint } : {}) }
              needsWorkRequest = false
              browserProgress = '已读取工作模式信息，正在核验豆包账号。'
            }
          }
          if (needsWorkRequest || !query.device_id) return undefined
        }
        if (!userAgent) return undefined
        return { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '), userAgent, referer, ...(secChUa ? { secChUa } : {}), query, capturedAt: new Date().toISOString() }
      },
      async verify(verifySignal: AbortSignal): Promise<Pick<DoubaoSession, 'userId' | 'name'> | undefined> {
        verifySignal.throwIfAborted()
        if (Date.now() < verifyRetryAt) return undefined
        try {
          const result = await cdp!.send('Runtime.evaluate', { expression: accountInfoPageProgram(ACCOUNT_INFO_URL), awaitPromise: true, returnByValue: true }, sessionId)
          verifySignal.throwIfAborted()
          const value = (result.result as { value?: Record<string, unknown> } | undefined)?.value
          const identity = !result.exceptionDetails && value?.status === 200 ? doubaoIdentity(value) : undefined
          verifyRetryAt = identity ? 0 : Date.now() + (value?.status === 429 ? 30_000 : 5000)
          return identity
        } catch {
          verifySignal.throwIfAborted()
          if (cdp!.socket.readyState !== 1) throw new Error('登录浏览器已关闭，请重新添加豆包工作账号。')
          verifyRetryAt = Date.now() + 5000
          return undefined
        }
      },
      async focus() { await cdp!.send('Page.bringToFront', {}, sessionId) },
      automation() {
        return {
          call: (method, params, timeoutMs) => cdp!.send(method, params, sessionId, timeoutMs),
          get onEvent() { return cdp!.onEvent },
          set onEvent(handler) { cdp!.onEvent = handler },
          close: async () => { await close() },
        }
      },
      async fetch(url: string, init: RequestInit, fetchSignal: AbortSignal) {
        const target = new URL(url)
        if (target.origin !== DOUBAO_ORIGIN) throw new Error('豆包页面请求仅允许访问官方站点。')
        fetchSignal.throwIfAborted()
        const pageDeadline = Date.now() + 15_000
        for (;;) {
          fetchSignal.throwIfAborted()
          const state = await cdp!.send('Runtime.evaluate', { expression: "({ready:document.readyState==='complete'&&location.origin==='https://www.doubao.com',wrongOrigin:location.href!=='about:blank'&&location.origin!=='https://www.doubao.com'})", returnByValue: true }, sessionId)
          const page = (state.result as { value?: { ready?: unknown; wrongOrigin?: unknown } } | undefined)?.value
          if (page?.wrongOrigin) throw new Error('豆包官方页面未能打开。')
          if (page?.ready) break
          if (Date.now() >= pageDeadline) throw new Error('豆包官方页面加载超时。')
          await delay(100, undefined, { signal: fetchSignal })
        }
        const headers = Object.fromEntries([...new Headers(init.headers)].filter(([name]) => !['cookie', 'user-agent', 'referer', 'origin', 'host', 'sec-ch-ua', 'content-length', 'connection'].includes(name.toLowerCase())))
        const body = typeof init.body === 'string' ? init.body : undefined
        const method = init.method || (body ? 'POST' : 'GET')
        const expression = browserRequestProgram(target.href, method, headers, body)
        const evaluated = await cdp!.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId, 300_000)
        fetchSignal.throwIfAborted()
        if (evaluated.exceptionDetails) throw new Error('豆包官方页面请求失败。')
        const value = (evaluated.result as { value?: { status?: number; contentType?: string; token?: string; body?: string; tooLarge?: boolean } } | undefined)?.value
        if (!value || value.tooLarge || typeof value.status !== 'number' || value.status < 200 || value.status > 599 || typeof value.body !== 'string') throw new Error('豆包官方页面返回了无效响应。')
        const cookieResult = await cdp!.send('Storage.getCookies')
        const rows = Array.isArray(cookieResult.cookies) ? cookieResult.cookies as Array<{ name?: unknown; value?: unknown; domain?: unknown; expires?: unknown }> : []
        const cookies = new Map<string, string>()
        for (const row of rows) {
          const domain = typeof row.domain === 'string' ? row.domain.replace(/^\./, '') : ''
          if (!(domain === 'doubao.com' || domain === 'www.doubao.com') || typeof row.name !== 'string' || typeof row.value !== 'string' || (typeof row.expires === 'number' && row.expires > 0 && row.expires * 1000 < Date.now())) continue
          if (!/^[!#$%&'*+.^_|~0-9A-Za-z-]+$/.test(row.name) || /[;\s\u0000-\u001f\u007f]/.test(row.value)) continue
          cookies.set(row.name, row.value)
        }
        if (value.token && !/[\r\n;]/.test(value.token)) cookies.set('msToken', value.token)
        const responseHeaders = new Headers()
        if (value.contentType) responseHeaders.set('content-type', value.contentType)
        if (value.token && !/[\r\n;]/.test(value.token)) responseHeaders.set('x-ms-token', value.token)
        const responseBody = [204, 205, 304].includes(value.status) ? null : value.body
        return { response: new Response(responseBody, { status: value.status, headers: responseHeaders }), cookie: [...cookies].map(([name, cookieValue]) => name + '=' + cookieValue).join('; ') }
      },
      async close() { signal.removeEventListener('abort', abort); await close() },
      progress: () => browserProgress,
    }
  } catch (error) { signal.removeEventListener('abort', abort); await close(); throw error }
}

export async function launchDoubaoWorkPage(directory: string, session: DoubaoSession, signal: AbortSignal): Promise<DoubaoPageAutomation> {
  const browser = await launchBrowser(directory, signal, session, true, browserCandidates().find(existsSync))
  return browser.automation()
}

/** Run one refusal retry in a disposable, plugin-owned official browser page. */
export async function requestInDoubaoPage(directory: string, session: DoubaoSession, url: string, init: RequestInit, signal: AbortSignal): Promise<BrowserFetchResult> {
  const browser = await launchBrowser(directory, signal, session, true)
  try { return await browser.fetch(url, init, signal) }
  finally { await browser.close() }
}

async function terminate(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    await new Promise<void>(resolve => execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolve()))
  } else {
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
    try { child.kill('SIGTERM') } catch { return }
    await Promise.race([exited, delay(1000)])
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
      await Promise.race([exited, delay(1000)])
    }
  }
}

async function terminateProfileProcesses(profile: string): Promise<void> {
  if (process.platform !== 'win32') return
  const escaped = profile.replace(/'/g, "''")
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  await new Promise<void>(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 8000 }, () => resolve()))
}
