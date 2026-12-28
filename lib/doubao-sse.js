var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var doubao_sse_exports = {};
__export(doubao_sse_exports, {
  ASYNC_STREAM_PATH: () => ASYNC_STREAM_PATH,
  CHAT_PATH: () => CHAT_PATH,
  DoubaoFrameParser: () => DoubaoFrameParser,
  MAX_RESPONSE_BYTES: () => MAX_RESPONSE_BYTES,
  ReplyText: () => ReplyText,
  workContent: () => workContent,
  workErrorCode: () => workErrorCode
});
module.exports = __toCommonJS(doubao_sse_exports);
const MAX_RESPONSE_BYTES = 8388608;
const CHAT_PATH = "/chat/completion";
const ASYNC_STREAM_PATH = "/chat/async/chunk_stream";
function parseFrame(block) {
  const frame = { data: "" };
  const data = [];
  for (const line of block.split(/\r\n|[\r\n]/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") frame.event = value;
    else if (field === "data") data.push(value);
  }
  frame.data = data.join("\n");
  if (!frame.event && frame.data === "[DONE]") return { event: "SSE_REPLY_END", data: '{"end_type":3}' };
  return frame.event || frame.data ? frame : void 0;
}
class DoubaoFrameParser {
  constructor(maxCharacters = Infinity) {
    this.maxCharacters = maxCharacters;
  }
  parts = [];
  size = 0;
  tail = "";
  skipLF = false;
  push(chunk, final = false) {
    if (!chunk && !final) return [];
    if (this.skipLF && chunk.startsWith("\n")) chunk = chunk.slice(1);
    const frames = [];
    const prefix = this.tail;
    const scan = prefix + chunk;
    const separators = /(?:\r\n|\r(?!\n)|\n){2}/g;
    let start = 0;
    let separator;
    while (separator = separators.exec(scan)) {
      const end = separator.index - prefix.length;
      if (this.size + end - start > this.maxCharacters) throw new Error("\u8C46\u5305\u6D41\u5F0F\u5E27\u8D85\u8FC7\u5927\u5C0F\u9650\u5236\u3002");
      const prior = this.parts.join("");
      const block = end < 0 ? prior.slice(0, end) : prior + chunk.slice(start, end);
      const frame = parseFrame(block);
      if (frame) frames.push(frame);
      this.parts = [];
      this.size = 0;
      start = end + separator[0].length;
    }
    const remaining = chunk.slice(start);
    this.skipLF = !final && !remaining && chunk.endsWith("\r");
    const tail = (start ? remaining : scan).slice(-2).match(/\r\n$|[\r\n]$/)?.[0] ?? "";
    if (this.size + remaining.length - tail.length > this.maxCharacters) throw new Error("\u8C46\u5305\u6D41\u5F0F\u5E27\u8D85\u8FC7\u5927\u5C0F\u9650\u5236\u3002");
    if (remaining) {
      this.parts.push(remaining);
      this.size += remaining.length;
    }
    this.tail = tail;
    if (final && this.size) {
      frames.push(...this.push("\n\n"));
      this.parts = [];
      this.size = 0;
      this.tail = "";
    }
    return frames;
  }
}
function workErrorCode(event, payload) {
  const data = payload;
  const code = Number(data?.error_code) || Number(data?.error_details?.error_code);
  if (code) return code;
  if (event === "STREAM_ERROR" || data?.error_details?.has_error === true) return Number(data?.code) || -1;
}
class MessageText {
  blocks = /* @__PURE__ */ new Map();
  channels = /* @__PURE__ */ new Map();
  active;
  thoughts = /* @__PURE__ */ new Map();
  summaries = /* @__PURE__ */ new Map();
  activeId = "";
  text = "";
  append(value, id = this.activeId) {
    this.activeId = id;
    if (!value) return;
    this.text += value;
    const prior = this.blocks.get(id)?.text ?? "";
    this.blocks.set(id, { text: prior + value, end: this.text.length });
  }
}
class ReplyText {
  messages;
  current;
  messageId;
  resumeId;
  beforeFull;
  constructor(previous) {
    this.messages = previous?.messages ?? /* @__PURE__ */ new Map();
    this.resumeId = previous?.messageId ?? previous?.resumeId;
    this.current = previous && !previous.messageId ? previous.current : new MessageText();
  }
  startAnswer() {
    const active = this.current.active;
    if (active !== "text" && active?.root) active.root.closed = true;
    this.current.active = "text";
  }
  select(messageId, full = false) {
    if (full && !messageId) messageId = this.resumeId;
    if (typeof messageId === "string" && messageId && this.messageId !== messageId) {
      const saved = this.messages.get(messageId);
      if (this.messageId) this.current = saved ?? new MessageText();
      else if (saved) {
        for (const [id, block] of this.current.blocks) saved.append(block.text, id || saved.activeId);
        for (const field of ["thoughts", "summaries"]) {
          for (const [id, text] of this.current[field]) saved[field].set(id, (saved[field].get(id) ?? "") + text);
        }
        for (const [id, channel] of this.current.channels) saved.channels.set(id, channel);
        saved.active = this.current.active ?? saved.active;
        if (this.current.activeId) saved.activeId = this.current.activeId;
        this.current = saved;
      }
      this.resumeId = void 0;
      this.messageId = messageId;
      this.messages.set(messageId, this.current);
    }
    if (full) {
      this.beforeFull = this.current.text;
      this.current.blocks.clear();
      this.current.activeId = "";
      this.current.text = "";
    }
  }
  finishFrame(text) {
    const prefix = this.beforeFull;
    this.beforeFull = void 0;
    return prefix ? this.suffix(text, prefix) : text;
  }
  resume() {
    if (this.resumeId) this.select(this.resumeId);
  }
  retract(id) {
    this.resume();
    const target = typeof id === "string" && id ? id : this.current.activeId;
    if (this.current.blocks.has(target)) {
      throw new Error("\u8C46\u5305\u64A4\u56DE\u4E86\u5DF2\u663E\u793A\u7684\u5185\u5BB9\uFF0C\u8BF7\u91CD\u65B0\u751F\u6210\u3002");
    }
  }
  suffix(text, prefix, atEnd = true) {
    if (!text.startsWith(prefix) || !atEnd && text !== prefix) {
      throw new Error("\u8C46\u5305\u4FEE\u6539\u4E86\u5DF2\u663E\u793A\u7684\u5185\u5BB9\uFF0C\u8BF7\u91CD\u65B0\u751F\u6210\u3002");
    }
    return text.slice(prefix.length);
  }
  thinkingRoot(id) {
    const channel = this.current.channels.get(id) ?? (this.resumeId ? this.messages.get(this.resumeId)?.channels.get(id) : void 0);
    return channel === "text" ? void 0 : channel;
  }
  reasoning(text, id, operation, field = "thoughts") {
    const key = id || "";
    const history = this.current[field];
    let prior = history.get(key) ?? "";
    const replace = this.beforeFull !== void 0 || Number(operation) === 2;
    const anonymous = history.get("");
    if (this.beforeFull !== void 0 && id && !prior && anonymous && text.startsWith(anonymous)) {
      prior = anonymous;
      history.delete("");
    }
    history.set(key, replace ? text : prior + text);
    return replace && text.startsWith(prior) ? text.slice(prior.length) : text;
  }
  delta(text, id, operation) {
    const message = this.current;
    if (id) message.activeId = id;
    if (text === void 0) return "";
    const block = this.beforeFull === void 0 && Number(operation) === 2 ? message.blocks.get(message.activeId) : void 0;
    const delta = block ? this.suffix(text, block.text, block.end === message.text.length) : text;
    message.append(delta);
    return delta;
  }
}
function workContent(event, payload, reply) {
  const select = (value, fallback) => {
    const row = value;
    const newer = row?.content_blocks_v2;
    return Array.isArray(newer) && newer.length ? newer : row?.content_block ?? fallback;
  };
  const data = payload;
  let blocks;
  if (event === "FULL_MSG_NOTIFY") {
    const message = data?.message;
    if (message?.user_type !== 2 && message?.user_type !== "2") return { blocks: void 0 };
    reply?.select(message.message_id, true);
    blocks = select(message);
    if (blocks === void 0 || Array.isArray(blocks) && !blocks.length) {
      let content = message.content;
      if (typeof content === "string" && content.trimStart().startsWith("[")) {
        try {
          const parsed = JSON.parse(content);
          if (Array.isArray(parsed) && parsed.length && parsed.every((item) => typeof item?.block_type === "number")) content = parsed;
        } catch {
        }
      }
      blocks = typeof content === "string" && content ? { block_type: 1e4, content: { text_block: { text: content } } } : select(content, Array.isArray(content) ? content : void 0);
    }
  } else if (event === "STREAM_MSG_NOTIFY") {
    reply?.select(data?.meta?.message_id);
    blocks = select(data?.content);
  } else if (Array.isArray(data?.patch_op)) {
    reply?.select(data.message_id);
    blocks = data.patch_op.flatMap((operation) => {
      if (operation?.patch_object != null && Number(operation.patch_object) !== 1) return [];
      const patch = operation?.patch_value ?? operation;
      const values = select(patch, patch);
      const type = Number(operation?.patch_type);
      if (type === 1 || type === 2 || type === 3) {
        for (const block of Array.isArray(values) ? values : [values]) {
          if (block && typeof block === "object") block.patch_type ??= type;
        }
      }
      return values;
    });
  } else {
    reply?.select(data?.message_id);
    blocks = select(payload, payload);
  }
  const questions = [];
  let waiting = false;
  const label = (value) => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  for (const block of Array.isArray(blocks) ? blocks : [blocks]) {
    const quick = block?.content?.quick_reply_block;
    if (block?.block_type === 10041 || block?.block_type === 10066 || Number(quick?.status) === 1 && [2, 7, 8, 9, 10, 12].includes(Number(quick.scene))) {
      return { blocks, confirmation: true };
    }
    const ask = block?.content?.interaction_ask_block;
    if (!ask || ask.status !== 1 && ask.status !== "1" || Number(ask.quick_reply_scene) === 11) continue;
    waiting = true;
    if (!Array.isArray(ask.questions)) continue;
    for (const question of ask.questions) {
      const title = label(question?.title);
      if (!title) continue;
      const options = Array.isArray(question.options) ? question.options.map((option) => label(option?.label)).filter(Boolean).slice(0, 4) : [];
      questions.push(options.length ? title + "\n\n" + options.join(" / ") : title);
    }
  }
  if (!waiting) return { blocks };
  return { blocks, question: questions.join("\n\n") || "\u8C46\u5305\u9700\u8981\u8865\u5145\u4FE1\u606F\uFF0C\u8BF7\u5728\u8C46\u5305\u5BA2\u6237\u7AEF\u67E5\u770B\u5177\u4F53\u95EE\u9898\u3002" };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ASYNC_STREAM_PATH,
  CHAT_PATH,
  DoubaoFrameParser,
  MAX_RESPONSE_BYTES,
  ReplyText,
  workContent,
  workErrorCode
});
