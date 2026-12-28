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
var qoder_client_exports = {};
__export(qoder_client_exports, {
  QODER_EFFORT_ORDER: () => QODER_EFFORT_ORDER,
  QoderUpstreamClient: () => QoderUpstreamClient,
  classifyQoderUpstreamError: () => classifyQoderUpstreamError,
  qoderModelOf: () => qoderModelOf
});
module.exports = __toCommonJS(qoder_client_exports);
var import_node_crypto = require("node:crypto");
var import_source_login = require("./source-login");
var import_qoder_upstream = require("./qoder-upstream");
var import_upstream = require("./upstream");
var import_upstream_errors = require("./upstream-errors");
const QODER_EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"];
const QODER_TABLE_LEVELS = QODER_EFFORT_ORDER.filter((level) => level !== "none");
const QODER_MODELS_PATH = "/algo/api/v2/model/list?Encode=1";
const QODER_CHAT_PATH = "/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1";
function qoderEndpoint(baseUrl, path) {
  return `${baseUrl.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
}
const QODER_OPENAPI = {
  cn: "https://openapi.qoder.com.cn",
  global: "https://openapi.qoder.sh"
};
const QODER_USAGE_PATH = "/api/v2/quota/usage";
const QODER_USAGE_PRESENTATION_PATH = "/sash/api/v2/me/usage";
function qoderOpenApiHeaders(credential) {
  return {
    Accept: "application/json",
    Authorization: `Bearer ${credential.token}`,
    "Cosy-ClientType": "10",
    "User-Agent": "Qoder"
  };
}
function qoderNumber(value) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) ? n : void 0;
}
function qoderRemainingOf(record, total) {
  const used = Math.max(0, qoderNumber(record["used"]) ?? 0);
  return Math.max(0, qoderNumber(record["remaining"]) ?? total - used);
}
function qoderQuotaBucket(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
  const record = value;
  const total = qoderNumber(record["total"]);
  if (total === void 0 || total < 0) return void 0;
  return { total, remaining: qoderRemainingOf(record, total) };
}
function qoderDedicatedPackage(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return void 0;
  const record = value;
  const id = typeof record["id"] === "string" ? record["id"].trim() : "";
  const total = qoderNumber(record["total"]);
  if (id === "" || total === void 0 || total <= 0) return void 0;
  const expiresAtMs = qoderEpochMs(record["expiresAt"] ?? record["expires_at"]);
  return {
    id,
    name: typeof record["name"] === "string" ? record["name"] : "",
    total,
    remaining: qoderRemainingOf(record, total),
    ...expiresAtMs === void 0 ? {} : { expiresAtMs }
  };
}
const QODER_EPOCH_CEILING_MS = 72581184e5;
function qoderEpochMs(value) {
  const ms = Math.floor((0, import_source_login.sourceExpiryMs)(value));
  return ms > 0 && ms <= QODER_EPOCH_CEILING_MS ? ms : void 0;
}
const CHAT_HEADERS_TIMEOUT_MS = 6e4;
const DIRECTORY_TIMEOUT_MS = 3e4;
function isUnsupportedRequestResponse(status, body) {
  if (status !== 403) return false;
  try {
    const value = JSON.parse(body);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const code = value["code"];
    return code === 10605 || code === "10605";
  } catch {
    return false;
  }
}
function classifyQoderUpstreamError(status, body = "") {
  if (isUnsupportedRequestResponse(status, body)) return "client";
  return (0, import_upstream_errors.classifyUpstreamHttpError)(status);
}
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block?.type === "text") text += typeof block.text === "string" ? block.text : "";
  }
  return text;
}
function toQoderMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  const callsByName = /* @__PURE__ */ new Map();
  const answered = /* @__PURE__ */ new Set();
  for (const raw of messages) {
    if (raw === null || typeof raw !== "object") continue;
    if (raw["role"] === "system" || raw["role"] === "developer") {
      out.push({ role: "system", content: textOf(raw["content"]) });
      continue;
    }
    if (raw["role"] === "user") {
      const content = raw["content"];
      out.push({ role: "user", content: Array.isArray(content) ? content : textOf(content) });
      continue;
    }
    if (raw["role"] === "assistant") {
      const toolCalls = [];
      if (Array.isArray(raw["tool_calls"])) {
        for (const call of raw["tool_calls"]) {
          if (call === null || typeof call !== "object") continue;
          const id = call["id"];
          if (typeof id !== "string" || id.length === 0) {
            throw new Error("toQoderMessages: assistant tool_call is missing an id; the tool loop cannot match the result back to it");
          }
          const fn = call["function"];
          const name = typeof fn === "object" && fn !== null ? fn["name"] : call["name"];
          if (typeof name !== "string" || name.length === 0) {
            throw new Error(`toQoderMessages: assistant tool_call "${id}" has no function name; the gateway cannot dispatch it`);
          }
          const args = typeof fn === "object" && fn !== null ? fn["arguments"] : call["arguments"];
          const calls = callsByName.get(name);
          if (calls) calls.ids.push(id);
          else callsByName.set(name, { ids: [id], next: 0 });
          toolCalls.push({
            id,
            type: "function",
            function: {
              name,
              arguments: typeof args === "string" ? args : JSON.stringify(args ?? {})
            }
          });
        }
      }
      const entry = { role: "assistant", content: textOf(raw["content"]) };
      if (toolCalls.length > 0) entry["tool_calls"] = toolCalls;
      out.push(entry);
      continue;
    }
    if (raw["role"] === "function") {
      const name = raw["name"];
      const calls = typeof name === "string" ? callsByName.get(name) : void 0;
      let callId;
      while (calls && calls.next < calls.ids.length) {
        const id = calls.ids[calls.next++];
        if (!answered.has(id)) {
          callId = id;
          break;
        }
      }
      if (callId === void 0) {
        throw new Error(`toQoderMessages: function message "${typeof name === "string" ? name : ""}" does not answer any assistant tool_call; the tool loop cannot match it`);
      }
      answered.add(callId);
      out.push({ role: "tool", tool_call_id: callId, content: textOf(raw["content"]) });
      continue;
    }
    if (raw["role"] === "tool" || raw["role"] === "toolResult") {
      const toolCallId = raw["tool_call_id"] ?? raw["toolCallId"];
      if (typeof toolCallId !== "string" || toolCallId.length === 0) {
        throw new Error("toQoderMessages: tool result message is missing tool_call_id; it cannot be linked to the calling assistant turn");
      }
      answered.add(toolCallId);
      out.push({ role: "tool", tool_call_id: toolCallId, content: textOf(raw["content"]) });
      continue;
    }
    throw new Error(`toQoderMessages: unsupported message role "${String(raw["role"])}"`);
  }
  return out;
}
function toQoderTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool, index) => {
    if (tool !== null && typeof tool === "object") {
      const fn = tool["function"];
      if (fn !== null && typeof fn === "object") {
        const name2 = fn["name"];
        if (typeof name2 !== "string" || name2.length === 0) {
          throw new Error(`toQoderTools: tool at index ${index} has no function name; the gateway cannot register it`);
        }
        return {
          type: "function",
          function: {
            name: name2,
            description: fn["description"] ?? "",
            parameters: fn["parameters"] ?? { type: "object", properties: {} }
          }
        };
      }
      const name = tool["name"];
      if (typeof name === "string" && name.length > 0) {
        return {
          type: "function",
          function: {
            name,
            description: tool["description"] ?? "",
            parameters: tool["parameters"] ?? { type: "object", properties: {} }
          }
        };
      }
    }
    throw new Error(`toQoderTools: tool at index ${index} has no name; the gateway cannot register it`);
  });
}
function buildQoderChatBody(source, model, options = {}) {
  const input = JSON.parse(source);
  const recordID = (0, import_node_crypto.randomUUID)();
  const messages = toQoderMessages(input["messages"]);
  const lastUser = [...messages].reverse().find((message) => message["role"] === "user");
  const lastText = textOf(lastUser?.["content"]);
  const parameters = {};
  const maxTokens = input["max_tokens"] ?? input["max_completion_tokens"];
  if (typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0) {
    parameters["max_tokens"] = maxTokens;
  }
  if (options.enableThinking === true) {
    parameters["enable_thinking"] = true;
    if (typeof options.reasoningEffort === "string" && options.reasoningEffort.length > 0) {
      parameters["reasoning_effort"] = options.reasoningEffort;
    }
  } else if (options.enableThinking === false) {
    parameters["enable_thinking"] = false;
  }
  return JSON.stringify({
    request_id: (0, import_node_crypto.randomUUID)(),
    request_set_id: recordID,
    chat_record_id: recordID,
    session_id: options.sessionId ?? `xdpool-${(0, import_node_crypto.randomUUID)()}`,
    stream: true,
    chat_task: "FREE_INPUT",
    is_reply: true,
    is_retry: false,
    source: 1,
    version: "3",
    session_type: "qodercli",
    agent_id: "agent_common",
    task_id: "common",
    code_language: "",
    chat_prompt: "",
    aliyun_user_type: "",
    system: "",
    messages,
    tools: input["tool_choice"] === "none" ? [] : toQoderTools(input["tools"]),
    parameters,
    chat_context: {
      chatPrompt: "",
      // Kept as the directory's own client sends it (`null`): the image rides in
      // `messages`, and this key is part of the envelope's shape.
      imageUrls: null,
      extra: {
        context: [],
        modelConfig: { key: model, ...options.enableThinking === void 0 ? {} : { is_reasoning: options.enableThinking } },
        originalContent: lastText
      },
      features: [],
      text: lastText
    },
    model_config: {
      key: model,
      source: "system",
      ...options.enableThinking === void 0 ? {} : { is_reasoning: options.enableThinking }
    },
    business: {
      product: "cli",
      version: "1.0.0",
      type: "agent",
      stage: "start",
      id: (0, import_node_crypto.randomUUID)(),
      name: lastText.slice(0, 30),
      begin_at: Date.now()
    }
  });
}
function readQoderCatalogShape(data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Qoder model list shape changed: top level is ${Array.isArray(data) ? "an array" : typeof data}, not a group envelope`);
  }
  const envelope = data;
  if (!("chat" in envelope)) {
    throw new Error(`Qoder model list shape changed: no \`chat\` group; groups present: ${Object.keys(envelope).slice(0, 12).join(", ") || "(none)"}`);
  }
  const chat = envelope["chat"];
  if (!Array.isArray(chat)) {
    throw new Error(`Qoder model list shape changed: \`chat\` is ${chat === null ? "null" : typeof chat}, not an array`);
  }
  return chat;
}
function qoderContextWindowOf(record) {
  const config = record["context_config"];
  if (config === null || typeof config !== "object" || Array.isArray(config)) return void 0;
  const tokenCountOf = (entry) => {
    if (entry === null || typeof entry !== "object") return void 0;
    const value = entry["token_count"];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
  };
  const sizes = Object.values(config).map(tokenCountOf).filter((value) => value !== void 0);
  return sizes.length === 0 ? void 0 : Math.max(...sizes);
}
const QODER_HIDDEN_MODEL_KEYS = /* @__PURE__ */ new Set(["auto", "ultimate", "efficient", "smodel", "cmodel"]);
function qoderModelOf(entry) {
  if (entry === null || typeof entry !== "object") return void 0;
  const record = entry;
  if (typeof record["key"] !== "string" || record["key"].length > 256) return void 0;
  const id = record["key"].trim();
  if (id === "" || QODER_HIDDEN_MODEL_KEYS.has(id)) return void 0;
  if (record["enable"] === false) return void 0;
  if (typeof record["display_name"] !== "string" || record["display_name"].length === 0) return void 0;
  const config = record["thinking_config"];
  const efforts = config?.enabled?.efforts;
  const isShape = efforts !== null && typeof efforts === "object" && !Array.isArray(efforts);
  const effortLevels = isShape ? QODER_TABLE_LEVELS.filter((level) => Object.prototype.hasOwnProperty.call(efforts, level)) : [];
  const defaultEffort = isShape ? QODER_TABLE_LEVELS.find((level) => {
    const row = efforts[level];
    return row !== null && typeof row === "object" && row["is_default"] === true;
  }) : void 0;
  const maxInputTokens = typeof record["max_input_tokens"] === "number" && Number.isFinite(record["max_input_tokens"]) && record["max_input_tokens"] > 0 ? record["max_input_tokens"] : void 0;
  const contextConfig = qoderContextWindowOf(record);
  const contextWindow = contextConfig === void 0 ? maxInputTokens : Math.max(contextConfig, maxInputTokens ?? 0);
  return {
    id,
    name: record["display_name"],
    ...maxInputTokens === void 0 ? {} : { maxInputTokens },
    ...contextWindow === void 0 ? {} : { contextWindow },
    supportsImages: record["is_vl"] === true,
    ...effortLevels.length === 0 ? {} : { effortLevels },
    ...defaultEffort === void 0 ? {} : { defaultEffort },
    ...effortLevels.length > 0 && config?.disabled === void 0 ? { alwaysThinking: true } : {}
  };
}
class QoderUpstreamClient {
  constructor(options) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }
  fetchImpl;
  baseUrl() {
    return import_qoder_upstream.QODER_GATEWAYS[this.options.region];
  }
  /**
   * Read the callable roster for this region. A row the parser cannot use is
   * skipped rather than failing the whole directory; a shape that moved
   * throws a named error.
   */
  async fetchModels(signal) {
    const credential = await this.options.credential();
    const url = qoderEndpoint(this.baseUrl(), QODER_MODELS_PATH);
    const headers = (0, import_qoder_upstream.buildCosyAuthHeaders)(Buffer.alloc(0), url, credential);
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      redirect: "error",
      // A directory read with no bound of its own would hold the gateway's
      // in-flight promise forever, and every later request would wait on it.
      signal: signal ?? AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`Qoder model list failed: HTTP ${response.status} ${await (0, import_upstream.readErrorBody)(response, 300, signal)}`);
    }
    const chat = readQoderCatalogShape(await response.json());
    const models = [];
    const seen = /* @__PURE__ */ new Set();
    for (const raw of chat) {
      const model = qoderModelOf(raw);
      if (model !== void 0 && !seen.has(model.id)) {
        seen.add(model.id);
        models.push(model);
      }
    }
    if (models.length === 0) throw new Error("Qoder model list contained no callable model");
    return models;
  }
  openApiBase() {
    return QODER_OPENAPI[this.options.region];
  }
  /** Read the display identity for an account whose saved session has no name. */
  async fetchUserInfo(signal) {
    const credential = await this.options.credential();
    const response = await this.fetchImpl(qoderEndpoint(this.openApiBase(), "/api/v1/userinfo"), {
      method: "GET",
      headers: qoderOpenApiHeaders(credential),
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)
    });
    if (!response.ok) throw new Error(`Qoder user info failed: HTTP ${response.status}`);
    const value = await response.json();
    const envelope = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
    const rawUser = envelope["data"] ?? value;
    const user = rawUser !== null && typeof rawUser === "object" && !Array.isArray(rawUser) ? rawUser : {};
    const name = [user["name"], user["nickname"], user["username"], user["user_name"]].find((field) => typeof field === "string" && field.trim() !== "") ?? "";
    const email = typeof user["email"] === "string" ? user["email"] : "";
    return { name, email };
  }
  /**
   * Read the account's usage, shaped the way the IDE panel presents it.
   *
   * Two routes carry different halves: the presentation route includes the
   * per-model dedicated packages, `quota/usage` is the older narrower shape.
   * Either alone renders something useful, so the first failing falls back to
   * the second rather than failing the whole read. Both failing throws — the
   * caller reports "usage unavailable" instead of an empty panel.
   */
  async fetchUsage(signal) {
    const credential = await this.options.credential();
    const headers = qoderOpenApiHeaders(credential);
    const read = async (path) => {
      const response = await this.fetchImpl(qoderEndpoint(this.openApiBase(), path), {
        method: "GET",
        headers,
        redirect: "error",
        signal: signal ?? AbortSignal.timeout(DIRECTORY_TIMEOUT_MS)
      });
      if (!response.ok) throw new Error(`Qoder usage failed: HTTP ${response.status} ${await (0, import_upstream.readErrorBody)(response, 300, signal)}`);
      return await response.json();
    };
    const parse = (value, source) => {
      const envelope = value === null || typeof value !== "object" ? {} : value;
      const usage = envelope["qoderUsage"] ?? envelope["data"] ?? value;
      if (usage === null || typeof usage !== "object") throw new Error("Qoder usage answered no usable document");
      const record = usage;
      const userQuota = qoderQuotaBucket(record["user_quota"] ?? record["userQuota"]);
      const addOnQuota = qoderQuotaBucket(record["add_on_quota"] ?? record["addOnQuota"]);
      const rawExpiry = record["expiresAt"] ?? record["expires_at"];
      const expiresAtMs = qoderEpochMs(rawExpiry);
      const neverExpires = expiresAtMs === void 0 && rawExpiry !== void 0 && rawExpiry !== null && rawExpiry !== "";
      const rawPackages = record["dedicated_resource_packages"] ?? record["dedicatedResourcePackages"];
      const packages = Array.isArray(rawPackages) ? rawPackages.map(qoderDedicatedPackage).filter((entry) => entry !== void 0) : [];
      if (userQuota === void 0 && addOnQuota === void 0 && packages.length === 0) {
        throw new Error("Qoder usage contained no usable quota");
      }
      const now = Date.now();
      const active = (expiry) => expiry === void 0 || expiry > now;
      return {
        ...userQuota !== void 0 && active(expiresAtMs) ? { userQuota } : {},
        ...addOnQuota === void 0 ? {} : { addOnQuota },
        dedicatedPackages: packages.filter((entry) => active(entry.expiresAtMs)),
        ...expiresAtMs === void 0 ? {} : { expiresAtMs },
        ...neverExpires ? { neverExpires: true } : {},
        source
      };
    };
    try {
      return parse(await read(QODER_USAGE_PRESENTATION_PATH), "presentation");
    } catch (error) {
      if (signal?.aborted) throw error;
      return parse(await read(QODER_USAGE_PATH), "quota");
    }
  }
  /**
   * Open one chat stream for a model. The caller owns the SSE translation;
   * a refusal answers as a classified error with the body truncated.
   */
  async chatStream(openAiBody, model, options = {}) {
    let plain;
    try {
      plain = buildQoderChatBody(openAiBody, model, options);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      return { ok: false, status: 400, kind: "client", message: detail === "" ? "invalid JSON request" : detail };
    }
    let credential;
    try {
      credential = await this.options.credential();
    } catch (error) {
      return { ok: false, status: 503, kind: "server", message: `credential read failed: ${String(error instanceof Error ? error.message : error)}` };
    }
    const url = qoderEndpoint(this.baseUrl(), QODER_CHAT_PATH);
    const bodyBytes = (0, import_qoder_upstream.encodeBody)(plain);
    const headers = (0, import_qoder_upstream.buildCosyAuthHeaders)(bodyBytes, url, credential);
    let response;
    const deadline = (0, import_upstream.headersDeadline)(options.signal, options.timeouts?.headersMs ?? CHAT_HEADERS_TIMEOUT_MS);
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers, ...options.extraHeaders },
        body: bodyBytes,
        redirect: "error",
        signal: deadline.signal
      });
    } catch (error) {
      if (options.signal?.aborted === true) {
        return { ok: false, status: 0, kind: "aborted", message: "cancelled by the caller" };
      }
      return { ok: false, status: 0, kind: "server", message: `transport error: ${String(error)}` };
    } finally {
      deadline.arrived();
    }
    if (!response.ok) {
      const text = await (0, import_upstream.readErrorBody)(response, 300, options.signal);
      deadline.abort();
      return {
        ok: false,
        status: response.status,
        kind: classifyQoderUpstreamError(response.status, text),
        message: text.slice(0, 300) || `Qoder returned HTTP ${response.status}`,
        // The rate limit's own wait time, carried out so the gateway can answer
        // with it: the in-stream path already relays one.
        retryAfter: response.headers.get("retry-after")
      };
    }
    return {
      ok: true,
      response: response.body === null ? response : new Response((0, import_upstream.withIdleWatchdog)(response.body, options.timeouts?.idleMs, options.signal, deadline.abort), {
        status: response.status,
        headers: response.headers
      })
    };
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  QODER_EFFORT_ORDER,
  QoderUpstreamClient,
  classifyQoderUpstreamError,
  qoderModelOf
});
