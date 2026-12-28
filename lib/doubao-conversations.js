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
var doubao_conversations_exports = {};
__export(doubao_conversations_exports, {
  DoubaoConversationStore: () => DoubaoConversationStore,
  MAX_CONVERSATION_BINDINGS: () => MAX_CONVERSATION_BINDINGS,
  MAX_CONVERSATION_MESSAGES: () => MAX_CONVERSATION_MESSAGES,
  conversationMessageHashes: () => conversationMessageHashes,
  conversationMetadata: () => conversationMetadata,
  conversationSignature: () => conversationSignature
});
module.exports = __toCommonJS(doubao_conversations_exports);
var import_node_crypto = require("node:crypto");
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
var import_file_lock = require("./file-lock");
const MAX_CONVERSATION_BINDINGS = 2048;
const MAX_CONVERSATION_MESSAGES = 4096;
const MAX_FILE_BYTES = 4e6;
const FILE_NAME = "conversation-bindings.json";
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const READ_FAILURE = "\u8C46\u5305\u4F1A\u8BDD\u7ED1\u5B9A\u65E0\u6CD5\u8BFB\u53D6\u3002\u4E3A\u907F\u514D\u91CD\u590D\u521B\u5EFA\u4E91\u7AEF\u4F1A\u8BDD\uFF0C\u5DF2\u505C\u6B62\u672C\u6B21\u8BF7\u6C42\u3002\u8BF7\u68C0\u67E5 conversation-bindings.json \u540E\u91CD\u8BD5\u3002";
const WRITE_FAILURE = "\u8C46\u5305\u4F1A\u8BDD\u7ED1\u5B9A\u4FDD\u5B58\u5931\u8D25\u3002\u4E3A\u907F\u514D\u4F1A\u8BDD\u5F52\u5C5E\u4E22\u5931\uFF0C\u5DF2\u505C\u6B62\u672C\u6B21\u8BF7\u6C42\u3002\u8BF7\u68C0\u67E5 conversation-bindings.json \u6240\u5728\u76EE\u5F55\u540E\u91CD\u8BD5\u3002";
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
function conversationMessageHashes(lines, cookie) {
  return lines.map((line) => (0, import_node_crypto.createHmac)("sha256", cookie || "doubao-work").update("doubao-work-conversation\0").update(line).digest("hex"));
}
function conversationSignature(modelId) {
  return (0, import_node_crypto.createHash)("sha256").update(modelId).digest("hex");
}
function conversationMetadata(current, payload, continuation = false, requestMode = "chat") {
  const value = record(payload);
  if (!value) return current;
  let next = current ? {
    conversationId: current.conversationId,
    requestMode,
    ...current.sectionId !== void 0 ? { sectionId: current.sectionId } : {},
    ...current.messageIndex !== void 0 ? { messageIndex: current.messageIndex } : {},
    ...current.localConversationId !== void 0 ? { localConversationId: current.localConversationId } : {}
  } : void 0;
  for (const row of [record(value.ack_client_meta), record(value.message), record(value.meta)]) {
    if (!row) continue;
    const rawId = row.conversation_id;
    const id = typeof rawId === "string" && IDENTIFIER.test(rawId) ? rawId : void 0;
    if (continuation && (!id || id !== current?.conversationId)) continue;
    if (id && id !== "0" && id !== next?.conversationId) next = { conversationId: id, requestMode };
    if (!next || id && id !== next.conversationId) continue;
    const index = typeof row.index_in_conv === "string" && /^\d+$/u.test(row.index_in_conv) ? Number(row.index_in_conv) : row.index_in_conv;
    const validIndex = typeof index === "number" && Number.isSafeInteger(index) && index >= 0;
    if (validIndex && next.messageIndex !== void 0 && index < next.messageIndex) continue;
    const rawSection = row.section_id;
    const rawLocal = row.local_conversation_id;
    if (typeof rawSection === "string" && IDENTIFIER.test(rawSection)) next.sectionId = rawSection;
    if (typeof rawLocal === "string" && IDENTIFIER.test(rawLocal)) next.localConversationId = rawLocal;
    if (validIndex) next.messageIndex = index;
  }
  return next;
}
function cleanConversation(value) {
  const row = record(value);
  if (!row || typeof row.conversationId !== "string" || row.conversationId === "0" || !IDENTIFIER.test(row.conversationId)) return void 0;
  const conversation = { conversationId: row.conversationId };
  if (row.requestMode === "chat" || row.requestMode === "task") conversation.requestMode = row.requestMode;
  if (typeof row.sectionId === "string" && IDENTIFIER.test(row.sectionId)) conversation.sectionId = row.sectionId;
  if (typeof row.messageIndex === "number" && Number.isSafeInteger(row.messageIndex) && row.messageIndex >= 0) conversation.messageIndex = row.messageIndex;
  if (typeof row.localConversationId === "string" && IDENTIFIER.test(row.localConversationId)) conversation.localConversationId = row.localConversationId;
  const context = record(row.context);
  if (context && typeof context.signature === "string" && context.signature !== "" && Array.isArray(context.messageHashes) && context.messageHashes.length <= MAX_CONVERSATION_MESSAGES && context.messageHashes.every((hash) => typeof hash === "string" && hash.length <= 128)) {
    conversation.context = { signature: context.signature, messageHashes: [...context.messageHashes] };
  }
  return conversation;
}
function cloneConversation(conversation) {
  return {
    ...conversation,
    ...conversation.context ? { context: { ...conversation.context, messageHashes: [...conversation.context.messageHashes] } } : {}
  };
}
function fitBindings(bindings) {
  const rows = Array.from(bindings.values());
  const serialize = () => JSON.stringify({ version: 1, bindings: rows });
  const text = serialize();
  let excess = Buffer.byteLength(text) - MAX_FILE_BYTES;
  if (excess <= 0) return text;
  const trim = (index, next) => {
    excess -= Buffer.byteLength(JSON.stringify(rows[index])) - Buffer.byteLength(JSON.stringify(next));
    rows[index] = next;
  };
  for (let index = 0; index < rows.length && excess > 0; index++) {
    const row = rows[index];
    const conversation = row.conversation;
    if (!conversation?.context) continue;
    const { context: _context, ...cursor } = conversation;
    trim(index, { ...row, conversation: cursor });
  }
  for (let index = 0; index < rows.length && excess > 0; index++) {
    const row = rows[index];
    if (row.conversation) trim(index, { sessionKey: row.sessionKey, userId: row.userId });
  }
  const fitted = serialize();
  if (Buffer.byteLength(fitted) > MAX_FILE_BYTES) {
    throw new Error(`\u8C46\u5305\u4F1A\u8BDD\u7ED1\u5B9A\u8D85\u8FC7 ${MAX_FILE_BYTES} \u5B57\u8282\u4E0A\u9650\uFF0C\u65E0\u6CD5\u4FDD\u7559\u6240\u6709\u5F52\u5C5E\u3002`);
  }
  for (const row of rows) bindings.set(row.sessionKey, row);
  return fitted;
}
class DoubaoConversationStore {
  file;
  warn;
  bindings = /* @__PURE__ */ new Map();
  accountGenerations = /* @__PURE__ */ new Map();
  queue = Promise.resolve();
  pending;
  writeQueued = false;
  readError;
  writeError;
  constructor(directory = "", options = {}) {
    this.warn = options.warn ?? (() => {
    });
    if (directory !== "") {
      this.file = (0, import_node_path.join)(directory, FILE_NAME);
      this.load();
    }
  }
  owner(sessionKey) {
    this.assertAvailable(sessionKey);
    return this.bindings.get(sessionKey)?.userId;
  }
  accountGeneration(userId) {
    return this.accountGenerations.get(userId) ?? 0;
  }
  isAccountGenerationCurrent(userId, generation) {
    return this.accountGeneration(userId) === generation;
  }
  get(sessionKey, userId, generation = this.accountGeneration(userId)) {
    this.assertAvailable(sessionKey);
    if (!this.isAccountGenerationCurrent(userId, generation)) return void 0;
    const binding = this.bindings.get(sessionKey);
    if (!binding || binding.userId !== userId || !binding.conversation) return void 0;
    return cloneConversation(binding.conversation);
  }
  rememberOwner(sessionKey, userId, generation = this.accountGeneration(userId)) {
    if (!this.isAccountGenerationCurrent(userId, generation)) return;
    this.assertAvailable(sessionKey);
    const binding = this.bindings.get(sessionKey);
    if (binding?.userId === userId) {
      if ([...this.bindings.keys()].at(-1) === sessionKey) return;
      this.bindings.delete(sessionKey);
      this.bindings.set(sessionKey, binding);
      this.schedule();
      return;
    }
    this.put({ sessionKey, userId });
  }
  set(sessionKey, userId, conversation, generation = this.accountGeneration(userId)) {
    if (!this.isAccountGenerationCurrent(userId, generation)) return;
    this.assertAvailable(sessionKey);
    const cleaned = cleanConversation(conversation);
    if (!cleaned) return;
    cleaned.context?.messageHashes.splice(0, Math.max(0, cleaned.context.messageHashes.length - MAX_CONVERSATION_MESSAGES));
    this.put({ sessionKey, userId, conversation: cleaned });
  }
  forget(sessionKey) {
    this.assertAvailable();
    if (!this.bindings.delete(sessionKey)) return;
    this.schedule();
  }
  /** Drop only the cloud cursor; the session keeps its account owner. */
  clearConversation(sessionKey, userId, generation) {
    if (userId !== void 0 && generation !== void 0 && !this.isAccountGenerationCurrent(userId, generation)) return;
    this.assertAvailable();
    const binding = this.bindings.get(sessionKey);
    if (!binding?.conversation) return;
    this.bindings.set(sessionKey, { sessionKey, userId: binding.userId });
    this.schedule();
  }
  forgetAccount(userId, saveAccounts) {
    const unbind = (bindings) => {
      let changed = false;
      for (const [key, binding] of bindings) {
        if (binding.userId !== userId) continue;
        bindings.set(key, { sessionKey: key });
        changed = true;
      }
      return changed;
    };
    return this.enqueue(async () => {
      this.assertAvailable();
      const staged = new Map(this.bindings);
      const changed = unbind(staged);
      if (changed) {
        try {
          await this.persist(staged);
        } catch {
          throw new Error(WRITE_FAILURE);
        }
      }
      try {
        saveAccounts?.();
      } catch (error) {
        if (changed) await this.persist();
        throw error;
      }
      this.accountGenerations.set(userId, this.accountGeneration(userId) + 1);
      if (unbind(this.bindings)) this.pending = void 0;
    });
  }
  async flush() {
    await this.queue;
    this.assertAvailable();
  }
  assertAvailable(sessionKey) {
    const failure = this.readError ?? this.writeError;
    if (failure) throw failure;
    const binding = sessionKey === void 0 ? void 0 : this.bindings.get(sessionKey);
    if (binding && !binding.userId) throw new Error("\u65E0\u6CD5\u786E\u8BA4\u6B64\u4F1A\u8BDD\u7684\u8C46\u5305\u8D26\u53F7\u5F52\u5C5E\uFF0C\u8BF7\u68C0\u67E5\u4F1A\u8BDD\u7ED1\u5B9A\u6216\u65B0\u5EFA\u4F1A\u8BDD\u3002");
  }
  put(binding) {
    if (this.bindings.size >= MAX_CONVERSATION_BINDINGS && !this.bindings.has(binding.sessionKey)) {
      throw new Error(`\u8C46\u5305\u4F1A\u8BDD\u7ED1\u5B9A\u6570\u91CF\u8FBE\u5230\u4E0A\u9650\uFF08${MAX_CONVERSATION_BINDINGS}\uFF09\uFF0C\u5DF2\u4FDD\u7559\u73B0\u6709\u7ED1\u5B9A\u3002`);
    }
    const next = new Map(this.bindings);
    next.delete(binding.sessionKey);
    next.set(binding.sessionKey, binding);
    const text = fitBindings(next);
    this.bindings = next;
    this.schedule(text);
  }
  enqueue(write) {
    const operation = this.queue.then(write);
    this.queue = operation.catch(() => {
    });
    return operation;
  }
  schedule(text) {
    if (!this.file) return;
    this.pending = text;
    if (this.writeQueued) return;
    this.writeQueued = true;
    this.enqueue(async () => {
      this.writeQueued = false;
      const snapshot = this.pending;
      this.pending = void 0;
      try {
        await this.persist(this.bindings, snapshot);
        this.writeError = void 0;
      } catch (error) {
        this.writeError = new Error(WRITE_FAILURE);
        this.warn("\u8C46\u5305\u4F1A\u8BDD\u7ED1\u5B9A\u4FDD\u5B58\u5931\u8D25\uFF1A" + (error instanceof Error ? error.message : String(error)));
        throw error;
      }
    });
  }
  async persist(bindings = this.bindings, snapshot) {
    const file = this.file;
    if (!file) return;
    const text = snapshot ?? fitBindings(bindings);
    (0, import_node_fs.mkdirSync)((0, import_node_path.dirname)(file), { recursive: true, mode: 448 });
    const temporary = (0, import_node_path.join)((0, import_node_path.dirname)(file), `.conversation-bindings-${(0, import_node_crypto.randomUUID)()}.tmp`);
    try {
      (0, import_node_fs.writeFileSync)(temporary, text, { encoding: "utf8", mode: 384 });
      await (0, import_file_lock.replaceFile)(temporary, file);
    } catch (error) {
      try {
        (0, import_node_fs.rmSync)(temporary, { force: true });
      } catch {
      }
      throw error;
    }
  }
  load() {
    const file = this.file;
    if (!file) return;
    try {
      const raw = JSON.parse((0, import_node_fs.readFileSync)(file, "utf8"));
      const document = record(raw);
      if (!document || document.version !== 1 || !Array.isArray(document.bindings)) throw new SyntaxError("invalid conversation bindings");
      const restored = /* @__PURE__ */ new Map();
      for (const entry of document.bindings) {
        const row = record(entry);
        if (!row || typeof row.sessionKey !== "string" || !/^[a-f0-9]{64}$/u.test(row.sessionKey)) continue;
        const { sessionKey, userId } = row;
        const previous = restored.get(sessionKey);
        if (typeof userId !== "string" || !userId.trim() || previous && previous.userId !== userId) {
          restored.set(sessionKey, { sessionKey });
        } else if (!previous) {
          restored.set(sessionKey, { sessionKey, userId, conversation: cleanConversation(row.conversation) });
        }
        if (restored.size >= MAX_CONVERSATION_BINDINGS) break;
      }
      this.bindings = restored;
    } catch (error) {
      const code = record(error)?.code;
      if (code === "ENOENT") return;
      this.readError = new Error(READ_FAILURE);
      const reason = error instanceof SyntaxError ? "\u7ED1\u5B9A\u6587\u4EF6\u683C\u5F0F\u65E0\u6548" : "\u65E0\u6CD5\u8BBF\u95EE\u7ED1\u5B9A\u6587\u4EF6";
      const detail = typeof code === "string" && Object.hasOwn(import_node_os.constants.errno, code) ? `\uFF08${code}\uFF09` : "";
      this.warn("\u8C46\u5305\u4F1A\u8BDD\u7ED1\u5B9A\u8BFB\u53D6\u5931\u8D25\uFF1A" + reason + detail);
    }
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DoubaoConversationStore,
  MAX_CONVERSATION_BINDINGS,
  MAX_CONVERSATION_MESSAGES,
  conversationMessageHashes,
  conversationMetadata,
  conversationSignature
});
