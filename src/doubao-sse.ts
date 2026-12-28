/** Doubao Work protocol adapted from dsh-doubao-dock and dsh-connect-doubao. */
export const MAX_RESPONSE_BYTES = 8_388_608
export const CHAT_PATH = '/chat/completion'
export const ASYNC_STREAM_PATH = '/chat/async/chunk_stream'

export interface DoubaoFrame { event?: string; data: string }

function parseFrame(block: string): DoubaoFrame | undefined {
  const frame: DoubaoFrame = { data: '' }
  const data: string[] = []
  for (const line of block.split(/\r\n|[\r\n]/)) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') frame.event = value
    else if (field === 'data') data.push(value)
  }
  frame.data = data.join('\n')
  if (!frame.event && frame.data === '[DONE]') return { event: 'SSE_REPLY_END', data: '{"end_type":3}' }
  return frame.event || frame.data ? frame : undefined
}

/** Adapted from Wahwayhale/dsh-connect-doubao's incremental SSE frame parser. */
export class DoubaoFrameParser {
  constructor(private readonly maxCharacters = Infinity) {}
  private parts: string[] = []
  private size = 0
  private tail = ''
  private skipLF = false

  push(chunk: string, final = false): DoubaoFrame[] {
    if (!chunk && !final) return []
    if (this.skipLF && chunk.startsWith('\n')) chunk = chunk.slice(1)
    const frames: DoubaoFrame[] = []
    const prefix = this.tail
    const scan = prefix + chunk
    const separators = /(?:\r\n|\r(?!\n)|\n){2}/g
    let start = 0
    let separator: RegExpExecArray | null
    while ((separator = separators.exec(scan))) {
      const end = separator.index - prefix.length
      if (this.size + end - start > this.maxCharacters) throw new Error('豆包流式帧超过大小限制。')
      const prior = this.parts.join('')
      const block = end < 0 ? prior.slice(0, end) : prior + chunk.slice(start, end)
      const frame = parseFrame(block)
      if (frame) frames.push(frame)
      this.parts = []
      this.size = 0
      start = end + separator[0].length
    }
    const remaining = chunk.slice(start)
    // Dispatch a blank line ending in CR now, even if its LF arrives in the next chunk.
    this.skipLF = !final && !remaining && chunk.endsWith('\r')
    const tail = (start ? remaining : scan).slice(-2).match(/\r\n$|[\r\n]$/)?.[0] ?? ''
    if (this.size + remaining.length - tail.length > this.maxCharacters) throw new Error('豆包流式帧超过大小限制。')
    if (remaining) { this.parts.push(remaining); this.size += remaining.length }
    this.tail = tail
    if (final && this.size) {
      frames.push(...this.push('\n\n'))
      this.parts = []
      this.size = 0
      this.tail = ''
    }
    return frames
  }
}

export function workErrorCode(event: string | undefined, payload: unknown): number | undefined {
  const data = payload as { error_code?: unknown; code?: unknown; error_details?: { has_error?: boolean; error_code?: unknown } } | undefined
  const code = Number(data?.error_code) || Number(data?.error_details?.error_code)
  if (code) return code
  if (event === 'STREAM_ERROR' || data?.error_details?.has_error === true) return Number(data?.code) || -1
}

interface ThinkingRoot { id: string; closed: boolean }

/** A full message can repeat text that was already streamed one block at a time. */
class MessageText {
  readonly blocks = new Map<string, { text: string; end: number }>()
  readonly channels = new Map<string, ThinkingRoot | 'text'>()
  active?: 'text' | { root?: ThinkingRoot; id?: string }
  readonly thoughts = new Map<string, string>()
  readonly summaries = new Map<string, string>()
  activeId = ''
  text = ''

  append(value: string, id = this.activeId): void {
    this.activeId = id
    if (!value) return
    this.text += value
    const prior = this.blocks.get(id)?.text ?? ''
    this.blocks.set(id, { text: prior + value, end: this.text.length })
  }
}

export class ReplyText {
  private readonly messages: Map<string, MessageText>
  current: MessageText
  private messageId?: string
  private resumeId?: string
  private beforeFull?: string

  constructor(previous?: ReplyText) {
    this.messages = previous?.messages ?? new Map()
    this.resumeId = previous?.messageId ?? previous?.resumeId
    this.current = previous && !previous.messageId ? previous.current : new MessageText()
  }

  startAnswer(): void {
    const active = this.current.active
    if (active !== 'text' && active?.root) active.root.closed = true
    this.current.active = 'text'
  }

  select(messageId: unknown, full = false): void {
    // A continuation can revise the last answer before repeating its message ID.
    if (full && !messageId) messageId = this.resumeId
    if (typeof messageId === 'string' && messageId && this.messageId !== messageId) {
      const saved = this.messages.get(messageId)
      if (this.messageId) this.current = saved ?? new MessageText()
      else if (saved) {
        // The first deltas on a continuation can precede the message ID.
        for (const [id, block] of this.current.blocks) saved.append(block.text, id || saved.activeId)
        for (const field of ['thoughts', 'summaries'] as const) {
          for (const [id, text] of this.current[field]) saved[field].set(id, (saved[field].get(id) ?? '') + text)
        }
        for (const [id, channel] of this.current.channels) saved.channels.set(id, channel)
        saved.active = this.current.active ?? saved.active
        if (this.current.activeId) saved.activeId = this.current.activeId
        this.current = saved
      }
      this.resumeId = undefined
      this.messageId = messageId
      this.messages.set(messageId, this.current)
    }
    // A full message can split or rename blocks. Compare the whole answer once.
    if (full) {
      this.beforeFull = this.current.text
      this.current.blocks.clear()
      this.current.activeId = ''
      this.current.text = ''
    }
  }

  finishFrame(text: string): string {
    const prefix = this.beforeFull
    this.beforeFull = undefined
    return prefix ? this.suffix(text, prefix) : text
  }

  resume(): void {
    if (this.resumeId) this.select(this.resumeId)
  }

  retract(id: unknown): void {
    this.resume()
    const target = typeof id === 'string' && id ? id : this.current.activeId
    if (this.current.blocks.has(target)) {
      throw new Error('豆包撤回了已显示的内容，请重新生成。')
    }
  }

  private suffix(text: string, prefix: string, atEnd = true): string {
    if (!text.startsWith(prefix) || (!atEnd && text !== prefix)) {
      throw new Error('豆包修改了已显示的内容，请重新生成。')
    }
    return text.slice(prefix.length)
  }

  thinkingRoot(id: string): ThinkingRoot | undefined {
    const channel = this.current.channels.get(id) ?? (this.resumeId ? this.messages.get(this.resumeId)?.channels.get(id) : undefined)
    return channel === 'text' ? undefined : channel
  }

  reasoning(text: string, id: string | undefined, operation: unknown, field: 'thoughts' | 'summaries' = 'thoughts'): string {
    const key = id || ''
    const history = this.current[field]
    let prior = history.get(key) ?? ''
    const replace = this.beforeFull !== undefined || Number(operation) === 2
    // A full message can supply the first ID for previously anonymous reasoning.
    const anonymous = history.get('')
    if (this.beforeFull !== undefined && id && !prior && anonymous && text.startsWith(anonymous)) {
      prior = anonymous
      history.delete('')
    }
    history.set(key, replace ? text : prior + text)
    return replace && text.startsWith(prior) ? text.slice(prior.length) : text
  }

  delta(text: string | undefined, id?: string, operation?: unknown): string {
    const message = this.current
    if (id) message.activeId = id
    if (text === undefined) return ''
    // Ordinary deltas may repeat. A block replacement can only grow at the end.
    const block = this.beforeFull === undefined && Number(operation) === 2
      ? message.blocks.get(message.activeId) : undefined
    const delta = block ? this.suffix(text, block.text, block.end === message.text.length) : text
    message.append(delta)
    return delta
  }
}

/** A patch can carry the same blocks in two formats during a protocol change. */
export function workContent(event: string | undefined, payload: unknown, reply?: ReplyText): {
  blocks: unknown; question?: string; confirmation?: boolean
} {
  const select = (value: unknown, fallback?: unknown) => {
    const row = value as { content_blocks_v2?: unknown; content_block?: unknown } | undefined
    const newer = row?.content_blocks_v2
    return Array.isArray(newer) && newer.length ? newer : row?.content_block ?? fallback
  }
  const data = payload as {
    content?: unknown; patch_op?: unknown; message_id?: unknown; meta?: { message_id?: unknown }
    message?: { message_id?: unknown; user_type?: unknown; content?: unknown }
  } | undefined
  let blocks: unknown
  if (event === 'FULL_MSG_NOTIFY') {
    const message = data?.message
    if (message?.user_type !== 2 && message?.user_type !== '2') return { blocks: undefined }
    reply?.select(message.message_id, true)
    blocks = select(message)
    if (blocks === undefined || (Array.isArray(blocks) && !blocks.length)) {
      let content = message.content
      if (typeof content === 'string' && content.trimStart().startsWith('[')) {
        try {
          const parsed = JSON.parse(content)
          if (Array.isArray(parsed) && parsed.length && parsed.every(item => typeof item?.block_type === 'number')) content = parsed
        } catch { /* Plain answers may start with a bracket. */ }
      }
      blocks = typeof content === 'string' && content
        ? { block_type: 10000, content: { text_block: { text: content } } }
        : select(content, Array.isArray(content) ? content : undefined)
    }
  } else if (event === 'STREAM_MSG_NOTIFY') {
    reply?.select(data?.meta?.message_id)
    blocks = select(data?.content)
  } else if (Array.isArray(data?.patch_op)) {
    reply?.select(data.message_id)
    blocks = data.patch_op.flatMap(operation => {
      if (operation?.patch_object != null && Number(operation.patch_object) !== 1) return []
      const patch = operation?.patch_value ?? operation
      const values = select(patch, patch)
      const type = Number(operation?.patch_type)
      if (type === 1 || type === 2 || type === 3) {
        for (const block of Array.isArray(values) ? values : [values]) {
          if (block && typeof block === 'object') block.patch_type ??= type
        }
      }
      return values
    })
  } else {
    reply?.select(data?.message_id)
    blocks = select(payload, payload)
  }

  // Tool results can contain examples of cards. Only top-level cards pause a turn.
  const questions: string[] = []
  let waiting = false
  const label = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  for (const block of Array.isArray(blocks) ? blocks : [blocks]) {
    const quick = block?.content?.quick_reply_block
    if (block?.block_type === 10041 || block?.block_type === 10066 ||
      (Number(quick?.status) === 1 && [2, 7, 8, 9, 10, 12].includes(Number(quick.scene)))) {
      return { blocks, confirmation: true }
    }
    const ask = block?.content?.interaction_ask_block
    if (!ask || (ask.status !== 1 && ask.status !== '1') || Number(ask.quick_reply_scene) === 11) continue
    waiting = true
    if (!Array.isArray(ask.questions)) continue
    for (const question of ask.questions) {
      const title = label(question?.title)
      if (!title) continue
      const options = Array.isArray(question.options)
        ? question.options.map((option: { label?: unknown }) => label(option?.label)).filter(Boolean).slice(0, 4)
        : []
      questions.push(options.length ? title + '\n\n' + options.join(' / ') : title)
    }
  }
  if (!waiting) return { blocks }
  return { blocks, question: questions.join('\n\n') || '豆包需要补充信息，请在豆包客户端查看具体问题。' }
}
