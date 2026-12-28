/**
 * Persistent Doubao Work session bindings, adapted from the DSH WTQ Pool
 * Doubao conversation store (MIT).
 *
 * Only session/account hashes and transport cursors live here: never message
 * bodies, cookies or other account secrets. The message prefix is represented
 * by HMAC digests keyed with the account's current web session.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { dirname, join } from 'node:path'
import { replaceFile } from './file-lock'

export interface DoubaoConversation {
  conversationId: string
  requestMode?: 'chat' | 'task'
  sectionId?: string
  messageIndex?: number
  localConversationId?: string
  context?: { signature: string; messageHashes: string[] }
}

interface StoredBinding {
  sessionKey: string
  // Keep unresolved keys across rewrites so they cannot be assigned as new sessions.
  userId?: string
  conversation?: DoubaoConversation
}

interface ConversationStoreOptions {
  warn?(message: string): void
}

export const MAX_CONVERSATION_BINDINGS = 2048
export const MAX_CONVERSATION_MESSAGES = 4096
const MAX_FILE_BYTES = 4_000_000
const FILE_NAME = 'conversation-bindings.json'
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
const READ_FAILURE = '豆包会话绑定无法读取。为避免重复创建云端会话，已停止本次请求。请检查 conversation-bindings.json 后重试。'
const WRITE_FAILURE = '豆包会话绑定保存失败。为避免会话归属丢失，已停止本次请求。请检查 conversation-bindings.json 所在目录后重试。'

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export function conversationMessageHashes(lines: readonly string[], cookie: string): string[] {
  return lines.map((line) => createHmac('sha256', cookie || 'doubao-work').update('doubao-work-conversation\0').update(line).digest('hex'))
}

export function conversationSignature(modelId: string): string {
  return createHash('sha256').update(modelId).digest('hex')
}

/**
 * Read the transport cursor advances from one upstream frame payload.
 *
 * Mirrors the DSH adapter's parser: an older frame cannot move the cursor back,
 * and a continuation cannot silently switch to another conversation.
 */
export function conversationMetadata(
  current: DoubaoConversation | undefined,
  payload: unknown,
  continuation = false,
  requestMode: 'chat' | 'task' = 'chat',
): DoubaoConversation | undefined {
  const value = record(payload)
  if (!value) return current
  let next = current ? {
    conversationId: current.conversationId,
    requestMode,
    ...(current.sectionId !== undefined ? { sectionId: current.sectionId } : {}),
    ...(current.messageIndex !== undefined ? { messageIndex: current.messageIndex } : {}),
    ...(current.localConversationId !== undefined ? { localConversationId: current.localConversationId } : {}),
  } : undefined
  for (const row of [record(value.ack_client_meta), record(value.message), record(value.meta)]) {
    if (!row) continue
    const rawId = row.conversation_id
    const id = typeof rawId === 'string' && IDENTIFIER.test(rawId) ? rawId : undefined
    if (continuation && (!id || id !== current?.conversationId)) continue
    if (id && id !== '0' && id !== next?.conversationId) next = { conversationId: id, requestMode }
    if (!next || (id && id !== next.conversationId)) continue
    const index = typeof row.index_in_conv === 'string' && /^\d+$/u.test(row.index_in_conv) ? Number(row.index_in_conv) : row.index_in_conv
    const validIndex = typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
    if (validIndex && next.messageIndex !== undefined && index < next.messageIndex) continue
    const rawSection = row.section_id
    const rawLocal = row.local_conversation_id
    if (typeof rawSection === 'string' && IDENTIFIER.test(rawSection)) next.sectionId = rawSection
    if (typeof rawLocal === 'string' && IDENTIFIER.test(rawLocal)) next.localConversationId = rawLocal
    if (validIndex) next.messageIndex = index
  }
  return next
}

function cleanConversation(value: unknown): DoubaoConversation | undefined {
  const row = record(value)
  if (!row || typeof row.conversationId !== 'string' || row.conversationId === '0' || !IDENTIFIER.test(row.conversationId)) return undefined
  const conversation: DoubaoConversation = { conversationId: row.conversationId }
  if (row.requestMode === 'chat' || row.requestMode === 'task') conversation.requestMode = row.requestMode
  if (typeof row.sectionId === 'string' && IDENTIFIER.test(row.sectionId)) conversation.sectionId = row.sectionId
  if (typeof row.messageIndex === 'number' && Number.isSafeInteger(row.messageIndex) && row.messageIndex >= 0) conversation.messageIndex = row.messageIndex
  if (typeof row.localConversationId === 'string' && IDENTIFIER.test(row.localConversationId)) conversation.localConversationId = row.localConversationId
  const context = record(row.context)
  if (context && typeof context.signature === 'string' && context.signature !== '' && Array.isArray(context.messageHashes)
    && context.messageHashes.length <= MAX_CONVERSATION_MESSAGES
    && context.messageHashes.every((hash) => typeof hash === 'string' && hash.length <= 128)) {
    conversation.context = { signature: context.signature, messageHashes: [...context.messageHashes] }
  }
  return conversation
}

function cloneConversation(conversation: DoubaoConversation): DoubaoConversation {
  return {
    ...conversation,
    ...(conversation.context ? { context: { ...conversation.context, messageHashes: [...conversation.context.messageHashes] } } : {}),
  }
}

/**
 * Shrink a snapshot to the file budget without dropping ownership.
 *
 * Context digests are reproducible, so they go first from the oldest entries;
 * cursors follow only when dropping every digest is not enough. Owners are
 * never dropped: if they alone exceed the budget the caller gets an error and
 * keeps the previous state.
 */
function fitBindings(bindings: Map<string, StoredBinding>): string {
  const rows = Array.from(bindings.values())
  const serialize = () => JSON.stringify({ version: 1, bindings: rows })
  const text = serialize()
  let excess = Buffer.byteLength(text) - MAX_FILE_BYTES
  if (excess <= 0) return text

  // Staged account deletions share rows with the live map. Replace only trimmed rows.
  const trim = (index: number, next: StoredBinding) => {
    excess -= Buffer.byteLength(JSON.stringify(rows[index])) - Buffer.byteLength(JSON.stringify(next))
    rows[index] = next
  }
  for (let index = 0; index < rows.length && excess > 0; index++) {
    const row = rows[index]
    const conversation = row.conversation
    if (!conversation?.context) continue
    const { context: _context, ...cursor } = conversation
    trim(index, { ...row, conversation: cursor })
  }
  for (let index = 0; index < rows.length && excess > 0; index++) {
    const row = rows[index]
    if (row.conversation) trim(index, { sessionKey: row.sessionKey, userId: row.userId })
  }
  const fitted = serialize()
  if (Buffer.byteLength(fitted) > MAX_FILE_BYTES) {
    throw new Error(`豆包会话绑定超过 ${MAX_FILE_BYTES} 字节上限，无法保留所有归属。`)
  }
  for (const row of rows) bindings.set(row.sessionKey, row)
  return fitted
}

/**
 * Session-owner and conversation-cursor store with one atomic JSON file.
 *
 * Memory is authoritative inside the process; writes are serialized through a
 * queue so a burst of cursor advances cannot interleave temp files or reorder a
 * completed context behind a newer cursor.
 */
export class DoubaoConversationStore {
  private readonly file: string | undefined
  private readonly warn: (message: string) => void
  private bindings = new Map<string, StoredBinding>()
  private accountGenerations = new Map<string, number>()
  private queue: Promise<void> = Promise.resolve()
  private pending?: string
  private writeQueued = false
  private readError?: Error
  private writeError?: Error

  constructor(directory = '', options: ConversationStoreOptions = {}) {
    this.warn = options.warn ?? (() => {})
    if (directory !== '') {
      this.file = join(directory, FILE_NAME)
      this.load()
    }
  }

  owner(sessionKey: string): string | undefined {
    this.assertAvailable(sessionKey)
    return this.bindings.get(sessionKey)?.userId
  }

  accountGeneration(userId: string): number {
    return this.accountGenerations.get(userId) ?? 0
  }

  isAccountGenerationCurrent(userId: string, generation: number): boolean {
    return this.accountGeneration(userId) === generation
  }

  get(sessionKey: string, userId: string, generation = this.accountGeneration(userId)): DoubaoConversation | undefined {
    this.assertAvailable(sessionKey)
    if (!this.isAccountGenerationCurrent(userId, generation)) return undefined
    const binding = this.bindings.get(sessionKey)
    if (!binding || binding.userId !== userId || !binding.conversation) return undefined
    return cloneConversation(binding.conversation)
  }

  rememberOwner(sessionKey: string, userId: string, generation = this.accountGeneration(userId)): void {
    if (!this.isAccountGenerationCurrent(userId, generation)) return
    this.assertAvailable(sessionKey)
    const binding = this.bindings.get(sessionKey)
    if (binding?.userId === userId) {
      if ([...this.bindings.keys()].at(-1) === sessionKey) return
      this.bindings.delete(sessionKey)
      this.bindings.set(sessionKey, binding)
      this.schedule()
      return
    }
    this.put({ sessionKey, userId })
  }

  set(sessionKey: string, userId: string, conversation: DoubaoConversation, generation = this.accountGeneration(userId)): void {
    if (!this.isAccountGenerationCurrent(userId, generation)) return
    this.assertAvailable(sessionKey)
    const cleaned = cleanConversation(conversation)
    if (!cleaned) return
    cleaned.context?.messageHashes.splice(0, Math.max(0, cleaned.context.messageHashes.length - MAX_CONVERSATION_MESSAGES))
    this.put({ sessionKey, userId, conversation: cleaned })
  }

  forget(sessionKey: string): void {
    this.assertAvailable()
    if (!this.bindings.delete(sessionKey)) return
    this.schedule()
  }

  /** Drop only the cloud cursor; the session keeps its account owner. */
  clearConversation(sessionKey: string, userId?: string, generation?: number): void {
    if (userId !== undefined && generation !== undefined && !this.isAccountGenerationCurrent(userId, generation)) return
    this.assertAvailable()
    const binding = this.bindings.get(sessionKey)
    if (!binding?.conversation) return
    this.bindings.set(sessionKey, { sessionKey, userId: binding.userId })
    this.schedule()
  }

  forgetAccount(userId: string, saveAccounts?: () => void): Promise<void> {
    // Keep only the host key digest so a deleted account's history cannot be reassigned.
    const unbind = (bindings: Map<string, StoredBinding>) => {
      let changed = false
      for (const [key, binding] of bindings) {
        if (binding.userId !== userId) continue
        bindings.set(key, { sessionKey: key })
        changed = true
      }
      return changed
    }
    return this.enqueue(async () => {
      this.assertAvailable()
      const staged = new Map(this.bindings)
      const changed = unbind(staged)
      if (changed) {
        try { await this.persist(staged) }
        catch { throw new Error(WRITE_FAILURE) }
      }
      try {
        saveAccounts?.()
      } catch (error) {
        if (changed) await this.persist()
        throw error
      }
      this.accountGenerations.set(userId, this.accountGeneration(userId) + 1)
      // Cursor updates may have arrived while the staged file was being replaced.
      if (unbind(this.bindings)) this.pending = undefined
    })
  }

  async flush(): Promise<void> {
    await this.queue
    this.assertAvailable()
  }

  private assertAvailable(sessionKey?: string): void {
    const failure = this.readError ?? this.writeError
    if (failure) throw failure
    const binding = sessionKey === undefined ? undefined : this.bindings.get(sessionKey)
    if (binding && !binding.userId) throw new Error('无法确认此会话的豆包账号归属，请检查会话绑定或新建会话。')
  }

  private put(binding: StoredBinding): void {
    if (this.bindings.size >= MAX_CONVERSATION_BINDINGS && !this.bindings.has(binding.sessionKey)) {
      throw new Error(`豆包会话绑定数量达到上限（${MAX_CONVERSATION_BINDINGS}），已保留现有绑定。`)
    }
    const next = new Map(this.bindings)
    next.delete(binding.sessionKey)
    next.set(binding.sessionKey, binding)
    const text = fitBindings(next)
    this.bindings = next
    this.schedule(text)
  }

  private enqueue(write: () => Promise<void>): Promise<void> {
    const operation = this.queue.then(write)
    this.queue = operation.catch(() => {})
    return operation
  }

  private schedule(text?: string): void {
    if (!this.file) return
    this.pending = text
    if (this.writeQueued) return
    this.writeQueued = true
    this.enqueue(async () => {
      // Changes during file replacement need a follow-up write.
      this.writeQueued = false
      const snapshot = this.pending
      this.pending = undefined
      try {
        await this.persist(this.bindings, snapshot)
        this.writeError = undefined
      } catch (error) {
        this.writeError = new Error(WRITE_FAILURE)
        this.warn('豆包会话绑定保存失败：' + (error instanceof Error ? error.message : String(error)))
        throw error
      }
    })
  }

  private async persist(bindings = this.bindings, snapshot?: string): Promise<void> {
    const file = this.file
    if (!file) return
    const text = snapshot ?? fitBindings(bindings)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = join(dirname(file), `.conversation-bindings-${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
      await replaceFile(temporary, file)
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch { /* Keep the original error. */ }
      throw error
    }
  }

  private load(): void {
    const file = this.file
    if (!file) return
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const document = record(raw)
      if (!document || document.version !== 1 || !Array.isArray(document.bindings)) throw new SyntaxError('invalid conversation bindings')
      const restored = new Map<string, StoredBinding>()
      for (const entry of document.bindings) {
        const row = record(entry)
        if (!row || typeof row.sessionKey !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sessionKey)) continue
        const { sessionKey, userId } = row
        const previous = restored.get(sessionKey)
        if (typeof userId !== 'string' || !userId.trim() || (previous && previous.userId !== userId)) {
          restored.set(sessionKey, { sessionKey })
        } else if (!previous) {
          restored.set(sessionKey, { sessionKey, userId, conversation: cleanConversation(row.conversation) })
        }
        if (restored.size >= MAX_CONVERSATION_BINDINGS) break
      }
      this.bindings = restored
    } catch (error) {
      const code = record(error)?.code
      if (code === 'ENOENT') return
      this.readError = new Error(READ_FAILURE)
      const reason = error instanceof SyntaxError ? '绑定文件格式无效' : '无法访问绑定文件'
      const detail = typeof code === 'string' && Object.hasOwn(constants.errno, code) ? `（${code}）` : ''
      this.warn('豆包会话绑定读取失败：' + reason + detail)
    }
  }
}
