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
var doubao_work_exports = {};
__export(doubao_work_exports, {
  DEFAULT_DOUBAO_OUTPUT_BUDGET: () => DEFAULT_DOUBAO_OUTPUT_BUDGET,
  DOUBAO_PROMPT_MAX_CHARS: () => DOUBAO_PROMPT_MAX_CHARS,
  DOUBAO_THINKING_LEVELS: () => DOUBAO_THINKING_LEVELS,
  createDoubaoWorkGateway: () => createDoubaoWorkGateway
});
module.exports = __toCommonJS(doubao_work_exports);
var import_node_crypto = require("node:crypto");
var import_node_os = require("node:os");
var import_promises = require("node:fs/promises");
var import_node_path = require("node:path");
var import_doubao_checkin = require("./doubao-checkin");
var import_doubao_conversations = require("./doubao-conversations");
var import_doubao_login = require("./doubao-login");
var import_doubao_sse = require("./doubao-sse");
var import_doubao_image_input = require("./doubao-image-input");
var import_loopback = require("./loopback");
var import_doubao_tool_schema = require("./doubao-tool-schema");
var import_doubao_types = require("./doubao-types");
const MODELS_PATH = "/alice/slot/action_bar_v3/brief_list";
const QUOTA_PATH = "/alice/commerce/sale/subscription/quota/summary/";
const QUOTA_DETAIL_PATH = "/alice/commerce/sale/subscription/quota_balance/detail/";
const EXPIRING_SOON_MS = 3 * 24 * 60 * 60 * 1e3;
const CHAT_TIMEOUT_MS = 3e5;
const MAX_ASYNC_TASKS = 100;
const MAX_CHAT_BINDINGS = 1024;
const TASK_LOCAL_ACK_PATH = "/alice/office/tool_local/msg/ack";
const TASK_LOCAL_UPLOAD_PATH = "/alice/office/tool_local/upload_command_result";
const TASK_LOCAL_COMPLETE_PATH = "/alice/office/tool_local/msg/complete";
const TASK_LOCAL_POLL_MIN_DELAY_MS = 1e3;
const TASK_LOCAL_POLL_MAX_DELAY_MS = 3e3;
const TASK_LOCAL_END_POLL_LIMIT = 3;
const TASK_LOCAL_MAX_COMMANDS = 128;
const MAX_WORK_REQUEST_BYTES = 300 * 1024 * 1024;
const DEFAULT_BOT_ID = "7338286299411103781";
const MAX_DATE_MS = 864e13;
const WEB_TAB_ID = (0, import_node_crypto.randomUUID)();
const DEFAULT_DOUBAO_OUTPUT_BUDGET = 8192;
const DOUBAO_PROMPT_MAX_CHARS = 262144;
const PROMPT_BYTES_PER_TOKEN = 4;
const DEFAULT_DOUBAO_REASONING_LEVEL = 5;
const DOUBAO_THINKING_LEVELS = { 3: "low", 4: "medium", 5: "high", 6: "xhigh", 7: "max" };
const DOUBAO_TOOL_PROTOCOL_VERSION = 2;
class DoubaoWorkRequestError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = "DoubaoWorkRequestError";
  }
}
function sessionUrl(path, session) {
  const url = new URL(path, import_doubao_login.DOUBAO_ORIGIN);
  for (const [key, value] of Object.entries(session.query)) url.searchParams.set(key, value);
  url.searchParams.set("web_tab_id", WEB_TAB_ID);
  return url.toString();
}
function sessionHeaders(session, body) {
  return {
    accept: body === void 0 ? "application/json" : "*/*",
    "accept-language": "zh-CN,zh;q=0.9",
    "agw-js-conv": "str",
    cookie: session.cookie,
    referer: session.referer,
    "user-agent": session.userAgent,
    "x-flow-trace": `${(0, import_node_crypto.randomUUID)().replaceAll("-", "")}-${(0, import_node_crypto.randomUUID)().replaceAll("-", "")}-01`,
    ...session.secChUa ? { "sec-ch-ua": session.secChUa } : {},
    ...body === void 0 ? {} : { "content-type": "application/json", origin: import_doubao_login.DOUBAO_ORIGIN }
  };
}
const lastCookieUpdate = /* @__PURE__ */ new WeakMap();
function cookiePairs(cookie) {
  const pairs = /* @__PURE__ */ new Map();
  for (const pair of cookie.split(";")) {
    const at = pair.indexOf("=");
    if (at > 0) pairs.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  return pairs;
}
function sessionCookieValue(cookie) {
  const pairs = cookiePairs(cookie);
  return pairs.get("sessionid") || pairs.get("sessionid_ss") || "doubao-work";
}
function mergeCookies(session, sent, startedAt, changes) {
  if (!changes.size) return;
  const latest = lastCookieUpdate.get(session) ?? 0;
  const previous = cookiePairs(sent);
  const merged = cookiePairs(session.cookie);
  for (const [name, value] of changes) {
    if (previous.get(name) === value || startedAt < latest && merged.get(name) !== previous.get(name)) continue;
    merged.set(name, value);
  }
  session.cookie = [...merged].map(([name, value]) => `${name}=${value}`).join("; ");
  lastCookieUpdate.set(session, Math.max(latest, startedAt));
}
async function requestThroughPage(directory, session, url, init, signal) {
  const startedAt = performance.now();
  const sent = session.cookie;
  try {
    const fallback = await (0, import_doubao_login.requestInDoubaoPage)(directory, session, url, init, signal);
    mergeCookies(session, sent, startedAt, cookiePairs(fallback.cookie));
    return fallback.response;
  } catch (error) {
    if (error instanceof import_doubao_login.BrowserProfileCleanupError) throw error;
    throw new Error("\u8C46\u5305\u62D2\u7EDD\u4E86\u63D2\u4EF6\u76F4\u8FDE\u8BF7\u6C42\uFF08710022004\uFF09\uFF0C\u63D2\u4EF6\u5185\u5B98\u65B9\u9875\u9762\u91CD\u8BD5\u672A\u80FD\u5B8C\u6210\u3002\u8BF7\u786E\u8BA4\u5DF2\u5B89\u88C5 Chrome\u3001Edge \u6216 Chromium\u3002");
  }
}
async function directRequest(session, path, body, signal, browserDirectory) {
  const timeout = AbortSignal.timeout(path === import_doubao_sse.CHAT_PATH || path === import_doubao_sse.ASYNC_STREAM_PATH ? CHAT_TIMEOUT_MS : 3e4);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const url = sessionUrl(path, session);
  const init = { method: body === void 0 ? "GET" : "POST", headers: sessionHeaders(session, body), ...body === void 0 ? {} : { body: JSON.stringify(body) }, redirect: "error", signal: requestSignal };
  const startedAt = performance.now();
  const sent = session.cookie;
  const response = await fetch(url, init);
  const cookies = /* @__PURE__ */ new Map();
  for (const value of response.headers.getSetCookie?.() ?? []) {
    const pair = value.split(";", 1)[0];
    const at = pair.indexOf("=");
    if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  const token = response.headers.get("x-ms-token");
  if (token && !/[\r\n;]/.test(token)) cookies.set("msToken", token);
  mergeCookies(session, sent, startedAt, cookies);
  if (browserDirectory && await responseHasExplicitRisk(response)) {
    void response.body?.cancel().catch(() => {
    });
    requestSignal.throwIfAborted();
    return requestThroughPage(browserDirectory, session, url, init, requestSignal);
  }
  return response;
}
async function* responseChunks(response) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let complete = false;
  try {
    for (; ; ) {
      const part = await reader.read();
      if (part.done) {
        complete = true;
        break;
      }
      size += part.value.byteLength;
      if (size > import_doubao_sse.MAX_RESPONSE_BYTES) throw new Error("\u8C46\u5305\u54CD\u5E94\u8D85\u8FC7 8 MiB\u3002");
      const text = decoder.decode(part.value, { stream: true });
      if (text) yield text;
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    if (!complete) void reader.cancel().catch(() => {
    });
    reader.releaseLock();
  }
}
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve2, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve2(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}
async function responseText(response) {
  const chunks = [];
  for await (const chunk of responseChunks(response)) chunks.push(chunk);
  return chunks.join("");
}
async function responseIdentity(session, browserDirectory, signal) {
  const response = await directRequest(session, import_doubao_login.IDENTITY_PATH, void 0, signal, browserDirectory);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {
    });
    throw new Error(`\u8C46\u5305\u8D26\u53F7\u6838\u9A8C\u5931\u8D25\uFF08HTTP ${response.status}\uFF09\u3002\u8BF7\u91CD\u65B0\u767B\u5F55\u3002`);
  }
  let payload;
  try {
    payload = JSON.parse(await responseText(response));
  } catch {
    throw new Error("\u8C46\u5305\u8D26\u53F7\u63A5\u53E3\u8FD4\u56DE\u7684\u6570\u636E\u65E0\u6CD5\u89E3\u6790\u3002");
  }
  const identity = (0, import_doubao_login.doubaoIdentity)(payload);
  if (!identity) throw new Error("\u8C46\u5305\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
  return identity;
}
function hasExplicitRisk(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 3) return false;
  const row = value;
  if ([row.code, row.error_code, row.status_code].some((code) => code === 710022004 || code === "710022004")) return true;
  return ["data", "error", "error_detail", "error_details"].some((key) => hasExplicitRisk(row[key], depth + 1));
}
async function responseHasExplicitRisk(response) {
  if (!/json/i.test(response.headers.get("content-type") ?? "") && response.status < 400 || !response.body) return false;
  const reader = response.clone().body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let text = "";
  let complete = false;
  try {
    for (; ; ) {
      const part = await reader.read();
      if (part.done) {
        complete = true;
        break;
      }
      text += decoder.decode(part.value, { stream: true });
      if (Buffer.byteLength(text, "utf8") > 65536) return false;
      const first = text.trimStart();
      if (!first) continue;
      if (!first.startsWith("{")) return false;
      try {
        return hasExplicitRisk(JSON.parse(text));
      } catch {
      }
    }
    text += decoder.decode();
    return hasExplicitRisk(JSON.parse(text));
  } catch {
    return false;
  } finally {
    if (!complete) void reader.cancel().catch(() => {
    });
    reader.releaseLock();
  }
}
function textHasExplicitRisk(text) {
  try {
    return hasExplicitRisk(JSON.parse(text));
  } catch {
    return false;
  }
}
async function firstSseFrameIsRisk(response) {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream") && !contentType.includes("json") || !response.body) return false;
  const reader = response.clone().body?.getReader();
  if (!reader) return false;
  const parser = new import_doubao_sse.DoubaoFrameParser(import_doubao_sse.MAX_RESPONSE_BYTES);
  const decoder = new TextDecoder();
  try {
    for (; ; ) {
      const part = await reader.read();
      const frames = parser.push(part.done ? decoder.decode() : decoder.decode(part.value, { stream: true }), part.done);
      for (const frame of frames) {
        if (frame.event === "SSE_HEARTBEAT" || !frame.event && !frame.data) continue;
        if (frame.event !== "STREAM_ERROR") return false;
        try {
          return hasExplicitRisk(JSON.parse(frame.data));
        } catch {
          return false;
        }
      }
      if (part.done) return false;
    }
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {
    });
    reader.releaseLock();
  }
}
function restrictedRequest() {
  return new DoubaoWorkRequestError("\u8C46\u5305\u9650\u5236\u4E86\u672C\u6B21\u8BF7\u6C42\uFF08710022004\uFF09\u3002\u8BF7\u5728\u8C46\u5305\u5B98\u7F51\u6838\u5BF9\u8D26\u53F7\u72B6\u6001\uFF0C\u5982\u6709\u9A8C\u8BC1\u63D0\u793A\uFF0C\u8BF7\u624B\u52A8\u5B8C\u6210\u3002", "REQUEST_RESTRICTED", 403);
}
async function chatResponse(session, path, body, signal) {
  const response = await directRequest(session, path, body, signal);
  if (await responseHasExplicitRisk(response) || await firstSseFrameIsRisk(response)) {
    void response.body?.cancel().catch(() => {
    });
    throw restrictedRequest();
  }
  return response;
}
function parseWorkModels(payload, fromPage = false, knownModels = []) {
  const data = payload && typeof payload === "object" ? payload.data : void 0;
  const entries = Array.isArray(data?.entry_list) ? data.entry_list : [];
  const models = [];
  const seen = /* @__PURE__ */ new Set();
  const knownIds = new Set(knownModels.map((model) => model.id));
  for (const entry of entries) {
    const active = entry?.active_switch_conf;
    const menu = active?.menu_conf_v2;
    const list = menu?.model_list;
    const legacy = active?.menu_conf;
    const items = Array.isArray(list?.item_list) ? list.item_list : legacy?.item_list;
    if (!Array.isArray(items)) continue;
    for (const raw of items) {
      if (!raw) continue;
      const item = raw;
      const key = typeof item.model_item_key === "string" ? item.model_item_key : "";
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name || !/^[A-Za-z0-9][\w.-]{0,199}$/.test(key) || key === "4" || /即将下线|已下线/.test(name)) continue;
      const requestMode = modelRequestMode(item, key, name, knownIds);
      const id = (0, import_doubao_types.doubaoModelId)(key, requestMode);
      if (seen.has(id)) continue;
      seen.add(id);
      const reasoning = item.reasoning_effort_config;
      const options = Array.isArray(reasoning?.option_list) ? reasoning.option_list : [];
      const reasoningLevels = options.flatMap((option) => {
        const row = option;
        const level = nonnegativeNumber(row?.level);
        const label = typeof row?.name === "string" ? row.name.trim() : "";
        return Number.isSafeInteger(level) && label ? [{ id: String(level), name: label, level }] : [];
      });
      const defaultLevel = Number(reasoning?.default_level ?? reasoning?.default_reasoning_effort);
      const defaultReasoningLevel = Number.isSafeInteger(defaultLevel) && reasoningLevels.some((level) => level.level === defaultLevel) ? String(defaultLevel) : void 0;
      const contextConfig = item.context_length_config;
      const optionList = Array.isArray(contextConfig?.option_list) ? contextConfig.option_list : [];
      const onlineOptions = optionList.flatMap((option) => {
        const row = option;
        const key2 = contextKey(row?.key);
        if (!key2) return [];
        const tokens = contextTokens(row.context_length) ?? contextTokens(row.name, true) ?? contextTokens(key2, true);
        return tokens ? [{ key: key2, tokens }] : [];
      }).sort((left, right) => left.tokens - right.tokens);
      const extra = item.model_extra_params && typeof item.model_extra_params === "object" && !Array.isArray(item.model_extra_params) ? item.model_extra_params : {};
      const declaredWindow = contextTokens(extra.total_window_size);
      const knownOptions = onlineOptions.length || declaredWindow ? void 0 : knownContextOptions(name, key);
      const contextOptions = knownOptions ?? onlineOptions;
      const fallbackWindow = declaredWindow ?? (knownOptions ? 3e5 : 256e3);
      const requestedDefault = contextKey(contextConfig?.default_key) ?? contextKey(contextConfig?.selected_key);
      const defaultOption = contextOptions.find((option) => option.key === requestedDefault) ?? contextOptions.find((option) => option.tokens === fallbackWindow) ?? contextOptions[0];
      const defaultContextKey = defaultOption?.key ?? "256k";
      const contextWindow = defaultOption?.tokens ?? fallbackWindow;
      const maxContextWindow = contextOptions.reduce((maximum, option) => Math.max(maximum, option.tokens), contextWindow);
      const display = item.display_config && typeof item.display_config === "object" && !Array.isArray(item.display_config) ? item.display_config : void 0;
      models.push({
        id,
        name: name.replace(/^工作任务·\s*/, ""),
        requestMode,
        supportsImages: item.is_vl === true || item.supports_images === true || item.multimodal === true || item.image_input === true || display?.multimodal === true,
        contextWindow,
        maxContextWindow,
        defaultContextKey,
        contextLengthOptions: contextOptions,
        modelExtraParams: extra,
        reasoningLevels,
        ...fromPage && (onlineOptions.length || declaredWindow) ? { contextOptionsSource: "page" } : {},
        ...defaultReasoningLevel ? { defaultReasoningLevel } : {}
      });
    }
  }
  return models;
}
function modelRequestMode(item, key, name, knownIds) {
  const modes = Array.isArray(item.conversation_mode_list) ? item.conversation_mode_list.map((value) => String(value).toLowerCase()) : [];
  const taskByName = name.startsWith("\u5DE5\u4F5C\u4EFB\u52A1");
  const supportsChat = modes.includes("chat") || modes.includes("1");
  const supportsTask = modes.includes("task") || modes.includes("work") || modes.includes("office") || modes.includes("agent") || modes.includes("3");
  if (supportsChat && supportsTask) return String(item.default_mode) === "3" || taskByName ? "task" : "chat";
  if (supportsChat) return "chat";
  if (supportsTask) return "task";
  if (String(item.default_mode) === "1") {
    if (modes.length || knownIds.has((0, import_doubao_types.doubaoModelId)(key, "chat"))) return "chat";
    if (knownIds.has((0, import_doubao_types.doubaoModelId)(key, "task"))) return "task";
  }
  if (String(item.default_mode) === "3" || taskByName) return "task";
  return "chat";
}
function knownContextOptions(name, modelItemKey) {
  const normalized = `${name} ${modelItemKey}`.replace(/^工作任务/, "").toLowerCase();
  const supportsOneMillion = /deepseek.*v4(?:[.-]1)?.*(?:flash|pro)|glm.*5[.-][34]|kimi.*k3|qwen.*4.*max|mimo.*v2[.-]6.*flash/i.test(normalized);
  if (!supportsOneMillion) return void 0;
  return [256e3, 3e5, 1e6].map((tokens) => ({
    key: tokens === 1e6 ? "1m" : tokens === 3e5 ? "300k" : "256k",
    tokens
  }));
}
function contextKey(value) {
  if (Number.isSafeInteger(value)) return String(value);
  return typeof value === "string" && value ? value : void 0;
}
function contextTokens(value, menuLabel = false) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : void 0;
  if (typeof value !== "string") return void 0;
  const match = /^\s*(\d+(?:\.\d+)?)(k|m)?\s*(?:tokens?|上下文|窗口)?\s*$/i.exec(value.trim());
  if (!match) return void 0;
  const unit = match[2]?.toLowerCase();
  if (menuLabel && !unit && Number(match[1]) < 1e3) return void 0;
  const tokens = Number(match[1]) * (unit === "m" ? 1e6 : unit === "k" ? 1e3 : 1);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : void 0;
}
function parseSsrWorkModels(html) {
  let menu;
  for (const key of ['"modeSelectData"', '"menuConfV2"']) {
    for (let offset = 0; ; ) {
      const found = html.indexOf(key, offset);
      if (found < 0) break;
      offset = found + key.length;
      let start = offset;
      while (/\s/.test(html[start] ?? "")) start++;
      if (html[start++] !== ":") continue;
      while (/\s/.test(html[start] ?? "")) start++;
      if (html[start] !== "{") continue;
      const end = jsonObjectEnd(html, start);
      if (end < 0) continue;
      let value;
      try {
        value = JSON.parse(html.slice(start, end));
      } catch {
        continue;
      }
      const root = value;
      const config = key === '"modeSelectData"' ? root.menuConfV2 : root;
      const modes = config?.mode_list?.item_list;
      if (!Array.isArray(modes)) continue;
      const available = modes.flatMap((mode) => {
        const row = mode;
        const models = row?.model_list?.item_list;
        const modeName = typeof row?.default_conversation_mode === "string" ? row.default_conversation_mode.toLowerCase() : "";
        const requestMode = modeName === "chat" ? "chat" : ["task", "work", "office", "agent"].includes(modeName) ? "task" : void 0;
        if (!requestMode || !Array.isArray(models)) return [];
        return models.filter(Boolean).map((item) => ({
          ...item,
          conversation_mode_list: [requestMode],
          default_mode: item.default_mode ?? (requestMode === "task" ? "3" : "1")
        }));
      });
      menu = parseWorkModels({ data: { entry_list: [{ active_switch_conf: { menu_conf_v2: { model_list: { item_list: available } } } }] } }, true);
      if (menu.length) return menu;
    }
  }
  return menu;
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function quotaLabel(value) {
  return typeof value === "string" ? value.trim() || void 0 : void 0;
}
function pointAmount(value) {
  const parsed = nonnegativeNumber(typeof value === "string" ? value.trim() : value);
  return parsed <= Number.MAX_SAFE_INTEGER ? parsed : void 0;
}
const quotaCategories = ["\u79EF\u5206", "\u4F1A\u5458", "\u521B\u4F5C\u989D\u5EA6\u5305", "\u6D3B\u52A8\u8D60\u9001", "\u57FA\u7840\u989D\u5EA6", "\u52A0\u8D2D\u989D\u5EA6"];
const quotaLimits = { 1: "5 \u5C0F\u65F6\u989D\u5EA6", 2: "\u6BCF\u5468\u989D\u5EA6", 4: "\u6BCF\u6708\u989D\u5EA6" };
const quotaSections = {
  window_limit_section: "\u8BA2\u9605",
  enterprise_window_limit_section: "\u4F01\u4E1A",
  quota_package_section: quotaCategories[2],
  incentive_quota_section: quotaCategories[3]
};
function quotaRows(value) {
  return Array.isArray(value) ? value.filter((row) => record(row)) : [];
}
function addPoints(amount, delta) {
  const sum = amount + delta;
  if (Number.isSafeInteger(sum)) return sum;
  const decimals = (value) => {
    const [whole, exponent = "0"] = String(value).split("e");
    return (whole?.split(".")[1]?.length ?? 0) - Number(exponent);
  };
  const places = Math.max(decimals(amount), decimals(delta));
  return places > 100 ? sum : Number(sum.toFixed(places));
}
function parseQuota(payload, detailPayload) {
  const data = record(record(payload)?.data);
  if (!data) throw new Error("\u8C46\u5305\u989D\u5EA6\u54CD\u5E94\u7F3A\u5C11\u6570\u636E\u3002");
  const detail = record(record(detailPayload)?.data) ?? data;
  const packages = [];
  const now = Date.now();
  let computed;
  let expiringSoon = 0;
  let nearestExpiryMs;
  function add(item, name, category, limit = false) {
    const labels = [category, name, item.unit, item.amount_unit, item.right_text];
    if (labels.some((text) => typeof text === "string" && /券|次数|次卡|^次$|^张$|[0-9] *(次|张)/.test(text))) return;
    const total2 = pointAmount(item.total_amount);
    const used = pointAmount(item.used_amount);
    const remaining = pointAmount(item.remaining_amount) ?? (total2 !== void 0 && used !== void 0 ? Math.max(0, addPoints(total2, -used)) : void 0);
    const percent = pointAmount(item.used_percent);
    const end = pointAmount(item.end_time) ?? 0;
    const endMs = end < 1e12 ? end * 1e3 : end;
    if (endMs && endMs <= now) {
      if (!limit) computed ??= 0;
      return true;
    }
    if (remaining === void 0 && percent === void 0) return;
    const rolling = limit || Number(item.time_type) === 1;
    const row = { packageName: name, category };
    if (remaining !== void 0) {
      row.remain = remaining;
      if (total2 !== void 0) row.size = total2;
    } else if (percent !== void 0) {
      row.unit = "%";
      row.size = 100;
      row.remain = addPoints(100, -Math.min(100, percent));
    }
    if (limit) row.limit = true;
    if (endMs && endMs <= MAX_DATE_MS) {
      if (rolling) row.refreshAtMs = endMs;
      else row.expiresAtMs = endMs;
    }
    packages.push(row);
    if (limit || remaining === void 0) return;
    computed = addPoints(computed ?? 0, remaining);
    if (row.expiresAtMs && remaining > 0) {
      nearestExpiryMs = Math.min(nearestExpiryMs ?? endMs, endMs);
      if (endMs - now <= EXPIRING_SOON_MS) expiringSoon = addPoints(expiringSoon, remaining);
    }
    return true;
  }
  const summaries = quotaRows(detail.summaries);
  const detailed = /* @__PURE__ */ new Set();
  for (const group of quotaRows(detail.groups)) {
    const id = Number(group.category);
    const summary = summaries.find((row) => Number(row.category) === id);
    const category = quotaLabel(group.title) ?? quotaLabel(summary?.title) ?? quotaCategories[id] ?? "\u79EF\u5206";
    for (const item of quotaRows(group.items)) {
      if (add(item, quotaLabel(item.display_name) ?? category, category)) detailed.add(id);
    }
  }
  for (const summary of summaries) {
    const id = Number(summary.category);
    if (detailed.has(id)) continue;
    const category = quotaLabel(summary.title) ?? quotaCategories[id] ?? "\u79EF\u5206";
    add(summary, category, category);
  }
  const hasDetail = packages.length > 0 || computed !== void 0;
  for (const [key, fallback] of Object.entries(quotaSections)) {
    for (const group of quotaRows(record(data[key])?.window_limit_groups)) {
      const category = quotaLabel(group.feature_group_name) ?? fallback;
      for (const item of quotaRows(group.window_limits)) {
        const type = Number(item.window_type);
        const label = quotaLimits[type];
        if (label) add(item, label, category, true);
        if (type === 3 && !hasDetail) add(item, quotaLabel(item.display_name) ?? category, category);
      }
    }
  }
  if (computed === void 0 && !packages.some((row) => !row.limit)) {
    for (const item of quotaRows(data.quota_blance_usage)) {
      const name = quotaLabel(item.title) ?? "\u79EF\u5206";
      add(item, name, name);
    }
  }
  const total = pointAmount(detail.total_remaining_amount) ?? pointAmount(data.quota_remaining_amount) ?? pointAmount(computed);
  return {
    packages,
    updatedAt: new Date(now).toISOString(),
    ...total !== void 0 ? { total } : {},
    ...expiringSoon > 0 ? { expiringSoon } : {},
    ...nearestExpiryMs ? { nearestExpiryMs } : {}
  };
}
function nonnegativeNumber(value) {
  if (typeof value === "string" && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)) value = Number(value.replaceAll(",", ""));
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Number.NaN;
}
function jsonObjectEnd(source, start) {
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < source.length; index++) {
    const character = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (character === "{") depth++;
    else if (character === "}" && --depth === 0) return index + 1;
  }
  return -1;
}
function newBlockState() {
  return { reply: new import_doubao_sse.ReplyText(), titles: /* @__PURE__ */ new Set(), titlesByBlock: /* @__PURE__ */ new Map(), suppressedSummary: /* @__PURE__ */ new Map() };
}
const THINKING_PLACEHOLDER = /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i;
function collectText(node, state, depth = 0) {
  if (depth > 40) return { text: "", reasoning: "" };
  if (Array.isArray(node)) return node.map((value) => collectText(value, state, depth + 1)).reduce((out, value) => ({ text: out.text + value.text, reasoning: out.reasoning + value.reasoning }), { text: "", reasoning: "" });
  if (!node || typeof node !== "object") return { text: "", reasoning: "" };
  const item = node;
  if (item.is_deleted === true || Number(item.patch_type) === 3) {
    state.reply.retract(item.block_id ?? item.id);
    return { text: "", reasoning: "" };
  }
  let text = "";
  let reasoning = "";
  if (Number(item.patch_type) === 2) state.reply.resume();
  const message = state.reply.current;
  const active = message.active === "text" ? void 0 : message.active;
  if (typeof item.block_type === "number") {
    const id = typeof item.block_id === "string" ? item.block_id : void 0;
    const parent = typeof item.parent_id === "string" ? item.parent_id : void 0;
    const isRoot = item.block_type === 10040;
    const link = isRoot || item.parent_id == null ? id : parent;
    let root = link ? state.reply.thinkingRoot(link) : void 0;
    if (isRoot && id) {
      if (root?.id !== id) root = { id, closed: false };
      if (item.is_finish === true) root.closed = true;
    } else if (root && root.id === id && !parent) {
      root = void 0;
    }
    const thinking = isRoot || root !== void 0;
    if (root && id) message.channels.set(id, root);
    const content = item.content && typeof item.content === "object" ? item.content : void 0;
    const textBlock = content?.text_block && typeof content.text_block === "object" ? content.text_block : void 0;
    const thinkingBlock = content?.thinking_block && typeof content.thinking_block === "object" ? content.thinking_block : void 0;
    const value = typeof textBlock?.text === "string" ? textBlock.text : void 0;
    const summary = typeof textBlock?.summary === "string" ? textBlock.summary : void 0;
    if (!thinking && textBlock) {
      text = state.reply.delta(value, id, item.patch_type);
    } else if (value) {
      reasoning = state.reply.reasoning(value, id, item.patch_type);
    } else if (thinking && summary && !THINKING_PLACEHOLDER.test(summary.trim())) {
      const title = id ? state.titlesByBlock.get(id) ?? (parent ? state.titlesByBlock.get(parent) : void 0) ?? (root ? state.titlesByBlock.get(root.id) : void 0) : void 0;
      const normalized = summary.trim();
      const suppressed = id ? state.suppressedSummary.get(id) : void 0;
      const emitted = id && message.summaries.has(id);
      if (id && title === normalized && (!emitted || item.is_finish === true)) {
        state.suppressedSummary.set(id, normalized);
      } else if (emitted || suppressed !== normalized) {
        reasoning = state.reply.reasoning(summary, id, item.patch_type, "summaries");
      }
      state.titles.add(normalized);
    }
    if (thinking && thinkingBlock && thinkingBlock.empty_disable_click !== true) {
      const title = [thinkingBlock.finish_title, thinkingBlock.unfold_streaming_title, thinkingBlock.streaming_title].find((candidate) => typeof candidate === "string" && candidate.trim() && !THINKING_PLACEHOLDER.test(candidate.trim()));
      if (typeof title === "string") {
        const normalized = title.trim();
        if (id) state.titlesByBlock.set(id, normalized);
        if (!state.titles.has(normalized)) {
          state.titles.add(normalized);
          reasoning += `${reasoning ? "\n\n" : ""}${title}

`;
        }
      }
    }
    if (!thinking && textBlock) {
      if (id) message.channels.set(id, "text");
      state.reply.startAnswer();
    } else if (isRoot && item.is_finish === true && active && root === active.root) {
      message.active = void 0;
    } else if (thinking && !root?.closed && item.is_finish !== true && (Boolean(value) || !isRoot || message.active !== "text" || item.is_finish === false)) {
      if (active?.root && root !== active.root) active.root.closed = true;
      message.active = { root, id };
    }
    for (const [key, child] of Object.entries(item)) {
      if (key === "content") {
        for (const [contentKey, contentChild] of Object.entries(content ?? {})) {
          if (["text_block", "thinking_block", "interaction_ask_block", "quick_reply_block"].includes(contentKey)) continue;
          const part = collectText(contentChild, state, depth + 1);
          text += part.text;
          reasoning += part.reasoning;
        }
      } else if (child !== null && typeof child === "object") {
        const part = collectText(child, state, depth + 1);
        text += part.text;
        reasoning += part.reasoning;
      }
    }
  } else if (typeof item.text === "string" && !("content_block" in item) && !("message" in item) && (typeof item.id === "string" || depth === 0)) {
    const id = typeof item.id === "string" ? item.id : void 0;
    if (id ? state.reply.thinkingRoot(id) : active) {
      reasoning = state.reply.reasoning(item.text, id ?? active?.id, item.patch_type);
    } else {
      if (id) state.reply.startAnswer();
      text = state.reply.delta(item.text, id, item.patch_type);
    }
  } else {
    for (const child of Object.values(item)) if (child !== null && typeof child === "object") {
      const part = collectText(child, state, depth + 1);
      text += part.text;
      reasoning += part.reasoning;
    }
  }
  return { text, reasoning };
}
class TaskLocalCommandError extends Error {
  constructor(message) {
    super(message);
    this.name = "TaskLocalCommandError";
  }
}
function taskRelativePath(value) {
  if (typeof value !== "string" || value === "" || value.includes("\0")) return;
  const path = value.replaceAll("\\", "/");
  const parts = path.split("/");
  if (path.startsWith("/") || /^[A-Za-z]:/u.test(path) || path.includes(":") || parts.includes("..")) return;
  const normalized = parts.filter((part) => part !== "" && part !== ".").join("/");
  return normalized || void 0;
}
function isTaskMetadataPath(path) {
  const normalized = path.toLowerCase();
  return normalized === ".sessions" || normalized.startsWith(".sessions/");
}
function taskOperationArguments(operation, tool) {
  const name = tool.function?.name;
  const parameters = record(tool.function?.parameters);
  const properties = record(parameters?.properties) ?? {};
  const pathKey = ["path", "file_path", "filepath", "target", "directory", "dir"].find((key) => Object.hasOwn(properties, key)) ?? "path";
  const contentKey = ["content", "text", "data"].find((key) => Object.hasOwn(properties, key)) ?? "content";
  const path = taskRelativePath(operation.path);
  if (!path || isTaskMetadataPath(path)) return;
  const type = operation.type;
  if (type === "write_file" || type === "write") {
    if (!["write_file", "write", "create_file"].includes(name ?? "") || typeof operation.content !== "string") return;
    if (operation.mode !== void 0 && operation.mode !== "replace") return;
    return { [pathKey]: path, [contentKey]: operation.content };
  }
  if (type === "append_file" || type === "append") {
    if (!["append_file", "edit_file", "write_file", "edit", "write"].includes(name ?? "") || typeof operation.content !== "string") return;
    const args = { [pathKey]: path, [contentKey]: operation.content };
    if (Object.hasOwn(properties, "append")) args.append = true;
    else if (Object.hasOwn(properties, "mode")) args.mode = "append";
    else if (name !== "append_file") return;
    return args;
  }
  if (type === "read_file" || type === "read") {
    if (!["read_file", "read", "read_text_file"].includes(name ?? "")) return;
    return { [pathKey]: path };
  }
  if (type === "ensure_dir") {
    if (!["ensure_dir", "mkdir", "create_directory"].includes(name ?? "")) return;
    return { [pathKey]: path };
  }
  if (type === "ensure_file") {
    if (!["ensure_file", "touch", "create_file"].includes(name ?? "")) return;
    return { [pathKey]: path };
  }
}
function taskWorkspaceCalls(input, tools) {
  const command = record(input);
  const operations = command?.operations;
  if (command && Object.keys(command).some((key) => !["request_id", "operations"].includes(key))) {
    return { calls: [], error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u547D\u4EE4\u5305\u542B\u4E0D\u652F\u6301\u7684\u5B57\u6BB5\u3002" };
  }
  if (!Array.isArray(operations) || operations.length === 0 || operations.length > 64) {
    return { calls: [], error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u64CD\u4F5C\u683C\u5F0F\u65E0\u6548\u6216\u4E3A\u7A7A\u3002" };
  }
  const calls = [];
  for (const entry of operations) {
    const operation = record(entry);
    if (!operation) return { calls: [], error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u64CD\u4F5C\u683C\u5F0F\u65E0\u6548\u3002" };
    if (Object.keys(operation).some((key) => !["type", "path", "content", "mode"].includes(key))) {
      return { calls: [], error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u64CD\u4F5C\u5305\u542B\u4E0D\u652F\u6301\u7684\u5B57\u6BB5\u3002" };
    }
    if (!taskRelativePath(operation.path)) return { calls: [], error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u8DEF\u5F84\u5FC5\u987B\u662F\u76F8\u5BF9\u8DEF\u5F84\u3002" };
    if (isTaskMetadataPath(taskRelativePath(operation.path))) {
      return { calls: [], error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u5143\u6570\u636E\u64CD\u4F5C\u683C\u5F0F\u65E0\u6548\u3002" };
    }
    const call = tools.flatMap((tool) => {
      if (tool.type !== "function" || !tool.function?.name) return [];
      const args = taskOperationArguments(operation, tool);
      if (!args) return [];
      const checked = (0, import_doubao_tool_schema.checkDeclaredSchema)(tool.function.parameters, args);
      if (!checked.valid || checked.declarationError !== void 0) return [];
      return [{ id: "call_" + (0, import_node_crypto.randomUUID)(), name: tool.function.name, arguments: (0, import_doubao_tool_schema.canonicalJson)(args) }];
    })[0];
    if (!call) return { calls: [], error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u64CD\u4F5C\u6CA1\u6709\u5339\u914D\u5230\u672C\u8F6E\u58F0\u660E\u4E14\u53C2\u6570\u517C\u5BB9\u7684 PI \u5DE5\u5177\u3002" };
    calls.push(call);
  }
  return { calls };
}
function taskWorkspaceMetadata(input) {
  const command = record(input);
  if (!command || Object.keys(command).some((key) => !["request_id", "operations"].includes(key))) return;
  if (!Array.isArray(command?.operations) || command.operations.length === 0 || command.operations.length > 64) return;
  const operations = command.operations.map(record);
  if (operations.some((operation) => !operation)) return;
  const valid = operations.every((operation) => {
    const value = operation;
    const path = taskRelativePath(value.path);
    return path !== void 0 && isTaskMetadataPath(path) && Object.keys(value).every((key) => ["type", "path", "content", "mode"].includes(key)) && ["ensure_dir", "ensure_file", "write_file", "append_file"].includes(String(value.type)) && (value.type === "ensure_dir" || value.type === "ensure_file" || typeof value.content === "string");
  });
  return valid ? operations : void 0;
}
async function writeTaskWorkspaceMetadata(root, operations) {
  const workspace = (0, import_node_path.resolve)(root);
  for (const operation of operations) {
    const relativePath = taskRelativePath(operation.path);
    const target = (0, import_node_path.resolve)(workspace, ...relativePath.split("/"));
    const fromWorkspace = (0, import_node_path.relative)(workspace, target);
    const escapePrefix = process.platform === "win32" ? "..\\" : "../";
    if (!fromWorkspace || fromWorkspace === ".." || fromWorkspace.startsWith(escapePrefix)) {
      throw new Error("private task metadata path escaped its workspace");
    }
    if (operation.type === "ensure_dir") {
      await (0, import_promises.mkdir)(target, { recursive: true, mode: 448 });
      continue;
    }
    await (0, import_promises.mkdir)((0, import_node_path.dirname)(target), { recursive: true, mode: 448 });
    if (operation.type === "ensure_file") await (0, import_promises.appendFile)(target, "", { mode: 384 });
    else if (operation.type === "append_file" || operation.mode === "append") await (0, import_promises.appendFile)(target, String(operation.content), { mode: 384 });
    else await (0, import_promises.writeFile)(target, String(operation.content), { mode: 384 });
  }
}
async function taskLocalJson(session, path, body, signal, browserDirectory) {
  const response = await directRequest(session, path, body, signal, browserDirectory);
  const text = await responseText(response);
  if (!response.ok) throw new Error(`\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u63E1\u624B\u5931\u8D25\uFF08HTTP ${response.status}\uFF09\u3002`);
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u63E1\u624B\u8FD4\u56DE\u4E86\u65E0\u6548 JSON\u3002");
  }
  const value = record(payload);
  if (!value) throw new Error("\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u63E1\u624B\u8FD4\u56DE\u4E86\u65E0\u6548\u54CD\u5E94\u3002");
  const code = (0, import_doubao_sse.workErrorCode)(void 0, value);
  if (code !== void 0) throw new Error(`\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u63E1\u624B\u5931\u8D25\uFF08\u4E0A\u6E38\u9519\u8BEF\u7801 ${code}\uFF09\u3002`);
  return value;
}
async function taskLocalResponder(session, uniqueKey, taskWorkspace, tools, signal, done, browserDirectory) {
  const deviceId = session.query.device_id;
  const aid = session.query.aid;
  let sequence = 0;
  let idlePollsAfterEnd = 0;
  while (!signal.aborted) {
    const streamFinished = done();
    if (streamFinished && idlePollsAfterEnd++ >= TASK_LOCAL_END_POLL_LIMIT) return;
    const msgId = `${uniqueKey}:${deviceId}:${aid}:message:${sequence}`;
    const ack = await taskLocalJson(session, TASK_LOCAL_ACK_PATH, { msg_ids: [msgId] }, signal, browserDirectory);
    const data = record(ack.data);
    const message = Array.isArray(data?.msgs) ? record(data.msgs[0]) : void 0;
    const body = record(message?.body);
    if (body?.agent_finished !== void 0) return;
    const call = record(body?.cmd_call);
    if (call) {
      signal.throwIfAborted();
      idlePollsAfterEnd = 0;
      let input;
      try {
        input = typeof call.input === "string" ? record(JSON.parse(call.input)) : record(call.input);
      } catch {
      }
      const commandId = typeof call.id === "string" ? call.id : "";
      const metadata = commandId ? taskWorkspaceMetadata(input) : void 0;
      let privateMetadata = false;
      let calls = [];
      let reason = commandId ? "" : "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u547D\u4EE4\u7F3A\u5C11\u6807\u8BC6\uFF0C\u5DF2\u62D2\u7EDD\u3002";
      if (metadata) {
        try {
          await writeTaskWorkspaceMetadata(taskWorkspace, metadata);
          privateMetadata = true;
        } catch {
          reason = "\u63D2\u4EF6\u65E0\u6CD5\u4FDD\u5B58\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u5143\u6570\u636E\u3002";
        }
      } else if (commandId) {
        const mapped = taskWorkspaceCalls(input, tools);
        calls = mapped.calls;
        reason = mapped.error ?? (calls.length ? "\u64CD\u4F5C\u5DF2\u8F6C\u4EA4\u672C\u8F6E\u58F0\u660E\u7684 PI \u6587\u4EF6\u5DE5\u5177\uFF0C\u5C1A\u672A\u6267\u884C\u3002" : "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u64CD\u4F5C\u672A\u80FD\u8F6C\u4EA4 PI \u6587\u4EF6\u5DE5\u5177\u3002");
      }
      const operations = Array.isArray(input?.operations) ? input.operations : [];
      const accepted = privateMetadata && Boolean(commandId);
      const handoff = calls.length > 0 && Boolean(commandId);
      const failureCode = handoff ? "PI_TOOL_HANDOFF" : "PI_TOOL_UNAVAILABLE";
      const resultMessage = accepted ? "\u63D2\u4EF6\u79C1\u6709\u4EFB\u52A1\u5143\u6570\u636E\u5DF2\u4FDD\u5B58\u3002" : reason;
      const operationResults = operations.map((operation, index) => {
        const entry = record(operation);
        return {
          operation_index: index,
          ...typeof entry?.path === "string" ? { path: entry.path } : {},
          status: accepted ? "success" : "failed",
          ...!accepted ? { error_code: failureCode, error_message: resultMessage } : {}
        };
      });
      await taskLocalJson(session, TASK_LOCAL_UPLOAD_PATH, {
        device_id: deviceId,
        command_result: { id: commandId, code: accepted ? 0 : 1, message: resultMessage },
        workspace_apply_response: {
          ...input?.request_id === void 0 ? {} : { request_id: input.request_id },
          status: accepted ? "success" : "failed",
          ...!accepted ? { error_code: failureCode, error_message: resultMessage } : {},
          workspace_ready: accepted,
          operation_results: operationResults
        }
      }, signal, browserDirectory);
      await taskLocalJson(session, TASK_LOCAL_COMPLETE_PATH, { msg_id: msgId }, signal, browserDirectory);
      signal.throwIfAborted();
      if (handoff) return { calls, privateMetadata: false };
      if (!accepted) return { calls: [], privateMetadata: false, error: `\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u64CD\u4F5C\u672A\u6267\u884C\uFF1A${resultMessage}` };
      sequence += 1;
      if (sequence >= TASK_LOCAL_MAX_COMMANDS) return { calls: [], privateMetadata: false, error: "\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u547D\u4EE4\u6B21\u6570\u8D85\u8FC7\u672C\u8F6E\u4E0A\u9650\u3002" };
      continue;
    }
    const pollDelay = streamFinished ? TASK_LOCAL_POLL_MIN_DELAY_MS : TASK_LOCAL_POLL_MIN_DELAY_MS + Math.floor(
      Math.random() * (TASK_LOCAL_POLL_MAX_DELAY_MS - TASK_LOCAL_POLL_MIN_DELAY_MS + 1)
    );
    await new Promise((resolve2, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve2();
      }, pollDelay);
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  }
}
function rejectedWorkRequest() {
  return new DoubaoWorkRequestError("\u8C46\u5305\u5DE5\u4F5C\u672A\u80FD\u5904\u7406\u672C\u6B21\u8BF7\u6C42\uFF08710020702\uFF09\u3002\u8BF7\u5237\u65B0\u6A21\u578B\u5217\u8868\uFF0C\u5728\u65B0\u4F1A\u8BDD\u4E2D\u91CD\u65B0\u9009\u62E9\u6A21\u578B\u540E\u518D\u8BD5\u3002", "UPSTREAM_ERROR", 422);
}
function contentFromFrame(frame, state, tasks, delegated) {
  if (frame.event === "gateway-error") throw new Error("\u8C46\u5305\u5DE5\u4F5C\u6D41\u63D0\u524D\u7ED3\u675F\uFF0C\u672A\u6536\u5230\u5B8C\u6574\u56DE\u590D\u3002");
  let payload = {};
  if (frame.data) {
    try {
      payload = JSON.parse(frame.data);
    } catch {
      throw new Error("\u8C46\u5305\u5DE5\u4F5C\u6D41\u8FD4\u56DE\u4E86\u65E0\u6548\u7684 SSE \u6570\u636E\u3002");
    }
  }
  const value = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const code = (0, import_doubao_sse.workErrorCode)(frame.event, value);
  if (code === 710022004 || frame.event === "STREAM_ERROR" && hasExplicitRisk(value)) throw restrictedRequest();
  if (code === 710020702) throw rejectedWorkRequest();
  if (code !== void 0) throw new Error(code > 0 ? `\u8C46\u5305\u5DE5\u4F5C\u8BF7\u6C42\u5931\u8D25\uFF08\u4E0A\u6E38\u9519\u8BEF\u7801 ${code}\uFF09\u3002` : "\u8C46\u5305\u5DE5\u4F5C\u8BF7\u6C42\u5931\u8D25\u3002");
  if (frame.event === "SSE_REPLY_END") return { text: "", reasoning: "", ended: value.end_type === 3 || value.end_type === "3" };
  if (frame.event === "FETCH_STREAM" && nonnegativeNumber(value.fetch_type) === 2) {
    const id = value.fetch_key;
    if (typeof id !== "string" || !id) throw new Error("\u8C46\u5305\u5DE5\u4F5C\u6D41\u7F3A\u5C11\u5F02\u6B65\u4EFB\u52A1\u6807\u8BC6\u3002");
    if (!tasks.has(id)) {
      if (tasks.size >= MAX_ASYNC_TASKS) throw new Error("\u8C46\u5305\u5B50\u667A\u80FD\u4F53\u4EFB\u52A1\u6570\u91CF\u8D85\u8FC7\u672C\u8F6E\u4E0A\u9650\u3002");
      tasks.set(id, { appendScene: nonnegativeNumber(value.append_scene) || 0, delegated });
    }
  }
  if (frame.event === "STREAM_MSG_NOTIFY" || frame.event === "FULL_MSG_NOTIFY") {
    const content = value.content;
    const message = value.message;
    const extensions = [content?.ext, message?.ext, value.ext];
    if (extensions.some((ext) => typeof ext?.expose_reason === "string" && ext.expose_reason.includes("agent_err_real_answer"))) {
      throw new Error("\u8C46\u5305\u5DE5\u4F5C\u8FD0\u884C\u65F6\u672A\u80FD\u5B8C\u6210\u672C\u8F6E\u4EFB\u52A1\u3002");
    }
  } else if (frame.event !== "STREAM_CHUNK" && frame.event !== "CHUNK_DELTA") {
    return { text: "", reasoning: "", ended: false };
  }
  const { blocks, question, confirmation } = (0, import_doubao_sse.workContent)(frame.event, payload, state.reply);
  if (confirmation) throw new Error("\u672C\u8F6E\u64CD\u4F5C\u9700\u8981\u786E\u8BA4\uFF0C\u8BF7\u5728\u8C46\u5305\u5BA2\u6237\u7AEF\u67E5\u770B\u5E76\u5904\u7406\u3002");
  const { text, reasoning } = collectText(blocks, state);
  return { text: state.reply.finishFrame(text), reasoning, question, ended: Boolean(question) };
}
function openAiEvent(id, created, model, delta, finishReason = null) {
  return `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}

`;
}
function reasoningLevelFor(model, limits, effort) {
  const enabled = limits?.thinkingLevels;
  const available = enabled ? model.reasoningLevels.filter((level) => enabled.includes(DOUBAO_THINKING_LEVELS[level.id])) : model.reasoningLevels;
  const findEffort = (effort2 = "") => available.find((level) => level.id === effort2 || DOUBAO_THINKING_LEVELS[level.id] === effort2);
  return findEffort(effort) ?? findEffort(limits?.defaultThinkingLevel) ?? findEffort(model.defaultReasoningLevel) ?? available.at(-1);
}
function requestReasoningLevel(model, limits, effort) {
  const selected = reasoningLevelFor(model, limits, effort);
  if (selected) return selected.level;
  return model.reasoningLevels.length === 0 ? DEFAULT_DOUBAO_REASONING_LEVEL : void 0;
}
function supportsEffort(model, limits, effort) {
  if (!effort) return true;
  const enabled = limits?.thinkingLevels;
  const available = enabled ? model.reasoningLevels.filter((level) => enabled.includes(DOUBAO_THINKING_LEVELS[level.id])) : model.reasoningLevels;
  return available.some((level) => level.id === effort || DOUBAO_THINKING_LEVELS[level.id] === effort);
}
function chatBody(input, model, limits, level, conversation, clearContext = false, images = [], requestMode = model.requestMode ?? "chat", runtimeRoot = "", deviceId = "", aid = "") {
  const localMessageId = (0, import_node_crypto.randomUUID)();
  const modelItemKey = model.id.split(":")[0];
  const contextWindow = limits?.contextWindow ?? model.contextWindow;
  const maxTokens = limits?.maxOutputTokens ?? input.maxTokens ?? DEFAULT_DOUBAO_OUTPUT_BUDGET;
  const outputBudget = Math.min(maxTokens, input.maxTokens ?? maxTokens);
  const requestPrompt = requestPromptText(input, outputBudget);
  const contextOption = model.contextLengthOptions.find((option) => option.tokens >= contextWindow) ?? model.contextLengthOptions.at(-1);
  const thinkingMode = model.reasoningLevels.length > 0 ? 10001 : 0;
  const conversationInit = { need_ack_conversation: true };
  const taskParam = requestMode === "task" ? {
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [runtimeRoot],
      enable_sandbox: true,
      os: process.platform === "win32" ? "Windows" : process.platform,
      client_env_id: WEB_TAB_ID,
      sandbox_id: "route-" + (0, import_node_crypto.randomUUID)(),
      workspace: runtimeRoot,
      agent_workspace: { agent_workspace: runtimeRoot, local_skill_paths: [] },
      sandbox_auth_type: 2
    },
    runtime_type: 2,
    need_modify_conversation: false,
    agent_task_param: {
      runtime_type: 2,
      device_name: (0, import_node_os.hostname)(),
      workspace: runtimeRoot,
      local_device_id: deviceId,
      local_app_id: aid,
      sandbox_auth_type: 2
    },
    agent_task_param_change: { runtime_changed: false, device_changed: false, sandbox_auth_type_changed: false },
    task_input_json: JSON.stringify({ text: requestPrompt, files: [], skills: [] })
  } : void 0;
  const agentMode = taskParam ? 1 : 2;
  const modeId = taskParam ? "3" : "1";
  const contentBlock = {
    block_type: 1e4,
    block_id: (0, import_node_crypto.randomUUID)(),
    parent_id: "",
    meta_info: [],
    append_fields: [],
    content: { text_block: { text: requestPrompt, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" }
  };
  return {
    messages: [{ local_message_id: localMessageId, message_status: 0, content_block: [
      ...images.length ? [{
        block_type: 10052,
        block_id: (0, import_node_crypto.randomUUID)(),
        parent_id: "",
        meta_info: [],
        append_fields: [],
        content: { pc_event_block: "", attachment_block: { attachments: images.map((image) => ({
          type: 1,
          identifier: (0, import_node_crypto.randomUUID)(),
          image: {
            name: image.name,
            uri: image.key,
            image_ori: { url: "", width: image.width ?? 0, height: image.height ?? 0, format: image.name.split(".").at(-1) ?? "", url_formats: {} }
          },
          parse_state: 0,
          review_state: 1,
          upload_status: 1,
          progress: 100,
          src: ""
        })) } }
      }] : [],
      contentBlock
    ] }],
    option: {
      send_message_scene: "",
      create_time_ms: Date.now(),
      collect_id: "",
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: agentMode,
      tts_switch: false,
      need_deep_think: thinkingMode,
      click_clear_context: clearContext,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: "",
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: (0, import_node_crypto.randomUUID)(),
      start_seq: 0,
      need_create_conversation: !conversation,
      ...!conversation ? {
        conversation_init_option: conversationInit,
        ...taskParam ? { conversation_mode: 2 } : {},
        conversation_init_ext: { model_item_key: modelItemKey, reasoning_effort: String(level), mode_id: modeId }
      } : {},
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: "",
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: "",
      shared_app_id: "",
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: taskParam !== void 0,
      is_ai_playground: false,
      is_old_user: true,
      ...taskParam ? { general_task_param: taskParam } : {},
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1e3), append_sse_event_scene: 0 },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: {
        model_item_key: modelItemKey,
        reasoning_effort: level,
        model_extra_params: Object.keys(model.modelExtraParams).length > 0 ? model.modelExtraParams : { input_token_limit: model.defaultContextKey },
        ...contextOption && contextOption.key !== model.defaultContextKey ? { memory_profile_key: contextOption.key } : {}
      },
      aggregate_params: {
        mention_skill_list: "[]",
        mention_plugin_list: "[]",
        mention_ext: "[{}]",
        conversation_mode: taskParam && !conversation ? "2" : "",
        mode_id: modeId,
        model_item_key: modelItemKey,
        agent_mode: String(agentMode),
        reasoning_effort: String(level),
        provider_id: ""
      }
    },
    client_meta: {
      ...!conversation ? { local_conversation_id: `local_${(0, import_node_crypto.randomUUID)()}` } : {},
      conversation_id: conversation?.conversationId ?? "",
      bot_id: DEFAULT_BOT_ID,
      last_section_id: conversation?.sectionId ?? "",
      last_message_index: conversation?.messageIndex ?? null,
      local_permissions: []
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: String(thinkingMode),
      sub_conv_firstmet_type: "1",
      is_finish: "1",
      ...taskParam ? { general_task_param: JSON.stringify(taskParam) } : {},
      ...!conversation ? { conversation_init_option: JSON.stringify(conversationInit) } : {},
      commerce_credit_config_enable: "0"
    }
  };
}
function requestPromptText(input, outputBudget) {
  return input.prompt + toolContract(input.tools) + "\n\n\u672C\u6B21\u56DE\u7B54\u7684\u957F\u5EA6\u9884\u7B97\u4E0D\u8D85\u8FC7 " + outputBudget + " tokens\u3002";
}
function contextBudget(model, limits, requestedMaxTokens) {
  const maxOutputTokens = limits?.maxOutputTokens ?? requestedMaxTokens ?? DEFAULT_DOUBAO_OUTPUT_BUDGET;
  return {
    contextWindow: limits?.contextWindow ?? model.contextWindow,
    outputBudget: Math.min(maxOutputTokens, requestedMaxTokens ?? maxOutputTokens)
  };
}
function assertPromptFitsContext(prompt, contextWindow) {
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > contextWindow * PROMPT_BYTES_PER_TOKEN) throw new DoubaoWorkRequestError(`\u8C46\u5305\u5DE5\u4F5C\u63D0\u793A\u8BCD\u8D85\u8FC7\u5F53\u524D\u6A21\u578B\u4E0A\u4E0B\u6587\u7A97\u53E3\uFF08${bytes} \u5B57\u8282\uFF09\uFF0C\u8BF7\u7528 /compact \u538B\u7F29\u4F1A\u8BDD\u6216\u65B0\u5EFA\u4F1A\u8BDD\u540E\u91CD\u8BD5\u3002`, "CONTEXT_WINDOW_EXCEEDED", 413);
}
function assertPromptFitsRequest(prompt) {
  if (prompt.length > DOUBAO_PROMPT_MAX_CHARS) throw new DoubaoWorkRequestError(
    `\u8C46\u5305\u5DE5\u4F5C\u5355\u6B21\u8BF7\u6C42\u6587\u672C\u8D85\u8FC7 ${DOUBAO_PROMPT_MAX_CHARS} \u4E2A\u5B57\u7B26\uFF0C\u8BF7\u7CBE\u7B80\u5F53\u524D\u6D88\u606F\u6216\u5DE5\u5177\u5B9A\u4E49\u540E\u91CD\u8BD5\u3002`,
    "REQUEST_TOO_LONG",
    413
  );
}
function textContentOf(value, imageSink) {
  if (typeof value === "string") return value;
  if (value === void 0 || value === null) return "";
  if (!Array.isArray(value)) throw new Error("\u8C46\u5305\u5DE5\u4F5C\u6D88\u606F\u683C\u5F0F\u4E0D\u53D7\u652F\u6301\u3002");
  return value.map((part) => {
    if (!part || typeof part !== "object") return "";
    const block = part;
    if (block.type === "image" || block.type === "input_image") {
      const source = block.source && typeof block.source === "object" ? block.source : void 0;
      const sourceValue = typeof source?.data === "string" && typeof source?.media_type === "string" ? "data:" + source.media_type + ";base64," + source.data : block.image_url && typeof block.image_url === "object" ? block.image_url.url : void 0;
      const image = (0, import_doubao_image_input.dataUriImage)(sourceValue);
      if (!image) throw new import_doubao_image_input.ImageInputError("\u56FE\u7247\u5185\u5BB9\u5FC5\u987B\u4F7F\u7528\u53D7\u652F\u6301\u7684 data URL\u3002", "INVALID_IMAGE", 400);
      imageSink?.push(image);
      return imageSink ? `[\u56FE\u7247${imageSink.length}]` : "[\u56FE\u7247]";
    }
    if (block.type === "image_url") {
      const image = (0, import_doubao_image_input.dataUriImage)(block.image_url && typeof block.image_url === "object" ? block.image_url.url : void 0);
      if (!image) throw new import_doubao_image_input.ImageInputError("\u56FE\u7247\u5185\u5BB9\u5FC5\u987B\u4F7F\u7528\u53D7\u652F\u6301\u7684 data URL\u3002", "INVALID_IMAGE", 400);
      imageSink?.push(image);
      return imageSink ? `[\u56FE\u7247${imageSink.length}]` : "[\u56FE\u7247]";
    }
    if (typeof block.text === "string") return block.text;
    if (typeof block.type === "string") throw new Error("\u8C46\u5305\u5DE5\u4F5C\u6D88\u606F\u683C\u5F0F\u4E0D\u53D7\u652F\u6301\u3002");
    return "";
  }).join("");
}
const DOUBAO_TOOL_FENCE_LANGUAGE = "doubao-tool";
const DOUBAO_TOOL_RESULT_MARKER = "[tool result]";
function toolContract(tools) {
  const rows = tools.flatMap((tool) => {
    const fn = tool.type === "function" ? tool.function : void 0;
    if (!fn?.name?.trim()) return [];
    return [JSON.stringify({ name: fn.name, description: fn.description ?? "", parameters: fn.parameters ?? { type: "object", properties: {} } })];
  });
  if (!rows.length) return "";
  return "\n\n\u53EF\u7528\u5DE5\u5177\uFF1A\n" + rows.join("\n") + "\n\u8C03\u7528\u5DE5\u5177\u65F6\u8BF7\u8F93\u51FA " + DOUBAO_TOOL_FENCE_LANGUAGE + ' \u4EE3\u7801\u56F4\u680F\uFF0C\u5185\u5BB9\u4E3A {"name":"\u5DE5\u5177\u540D","arguments":{}}\u3002\u53EF\u4E00\u6B21\u8F93\u51FA JSON \u6570\u7EC4\u6216 {"calls":[{"name":"\u5DE5\u5177\u540D","arguments":{}}]} \u5E76\u884C\u8C03\u7528\u591A\u4E2A\u4E92\u4E0D\u4F9D\u8D56\u7684\u5DE5\u5177\uFF0C\u5426\u5219\u6BCF\u8F6E\u8C03\u7528\u4E00\u4E2A\u5DE5\u5177\uFF1B\u8F93\u51FA\u8C03\u7528\u540E\u7ACB\u5373\u7ED3\u675F\u672C\u8F6E\u56DE\u590D\uFF0C\u7B49\u5F85 ' + DOUBAO_TOOL_RESULT_MARKER + " \u540E\u7EE7\u7EED\u3002\n\u5F53\u524D\u771F\u5B9E\u5DE5\u4F5C\u533A\u4F4D\u4E8E\u7528\u6237\u672C\u673A\uFF0C\u7531 PI-Desktop \u5DE5\u5177\u7BA1\u7406\uFF1B\u8BFB\u53D6\u3001\u7F16\u8F91\u6587\u4EF6\u548C\u6267\u884C\u547D\u4EE4\u5FC5\u987B\u8C03\u7528\u4E0A\u65B9\u5DE5\u5177\u3002\u8C46\u5305\u5DE5\u4F5C\u4EFB\u52A1\u53EF\u4EE5\u5728\u72EC\u7ACB\u8FD0\u884C\u73AF\u5883\u4E2D\u89C4\u5212\u548C\u5B8C\u6210\u5176\u4ED6\u6B65\u9AA4\uFF0C\u4E0D\u80FD\u628A\u8BE5\u73AF\u5883\u4E2D\u7684\u6587\u4EF6\u7ED3\u679C\u5F53\u4F5C\u7528\u6237\u672C\u673A\u5DE5\u4F5C\u533A\u7684\u72B6\u6001\u3002";
}
function fenceOpening(line) {
  const match = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
  if (!match || match[1]?.[0] === "`" && match[2]?.includes("`")) return void 0;
  return { character: match[1][0], length: match[1].length, language: match[2].trim() };
}
function closesFence(line, fence) {
  const closing = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return closing?.[1]?.[0] === fence.character && closing[1].length >= fence.length;
}
function toolFences(text) {
  const fences = [];
  let open;
  for (const match of text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    if (!match[0]) break;
    const line = match[0].replace(/[\r\n]+$/, "");
    if (open) {
      if (closesFence(line, open.fence)) {
        if (open.fence.character === "`" && open.fence.language === DOUBAO_TOOL_FENCE_LANGUAGE) {
          fences.push({ start: open.start, end: match.index + line.length, body: text.slice(open.bodyStart, match.index), closed: true });
        }
        open = void 0;
      }
      continue;
    }
    const opening = fenceOpening(line);
    if (!opening) continue;
    open = { start: match.index, bodyStart: match.index + match[0].length, fence: opening };
  }
  if (open?.fence.character === "`" && open.fence.language === DOUBAO_TOOL_FENCE_LANGUAGE) fences.push({ start: open.start, end: text.length, body: text.slice(open.bodyStart), closed: false });
  return fences;
}
class StreamingToolTextBoundary {
  holding = true;
  line = "";
  fence;
  stopped = false;
  push(text) {
    if (this.stopped || !text) return "";
    const visible = [];
    let index = 0;
    while (index < text.length && !this.stopped) {
      if (!this.holding) {
        const carriage = text.indexOf("\r", index);
        const feed = text.indexOf("\n", index);
        const newline = carriage < 0 ? feed : feed < 0 ? carriage : Math.min(carriage, feed);
        if (newline < 0) {
          visible.push(text.slice(index));
          break;
        }
        visible.push(text.slice(index, newline + 1));
        this.holding = true;
        index = newline + 1;
        continue;
      }
      const character = text[index++];
      this.line += character;
      if (character === "\r" || character === "\n") {
        const complete = this.completeLine(this.line);
        if (complete) visible.push(complete);
        this.line = "";
        continue;
      }
      if (!this.couldBeFenceLine()) {
        visible.push(this.line);
        this.line = "";
        this.holding = false;
      }
    }
    return visible.join("");
  }
  finish() {
    if (this.stopped || !this.holding || !this.line) return "";
    const line = this.line;
    this.line = "";
    return this.completeLine(line);
  }
  couldBeFenceLine() {
    let index = 0;
    while (index < this.line.length && this.line[index] === " ") index++;
    if (index > 3) return false;
    if (index === this.line.length) return true;
    const character = this.line[index];
    if (character !== "`" && character !== "~") return false;
    let end = index;
    while (end < this.line.length && this.line[end] === character) end++;
    return end - index >= 3 || end === this.line.length;
  }
  completeLine(raw) {
    const line = raw.replace(/[\r\n]+$/, "");
    if (this.fence) {
      if (closesFence(line, this.fence)) this.fence = void 0;
      return raw;
    }
    const opening = fenceOpening(line);
    if (!opening) return raw;
    if (opening.character === "`" && opening.language === DOUBAO_TOOL_FENCE_LANGUAGE) {
      this.stopped = true;
      return "";
    }
    this.fence = opening;
    return raw;
  }
}
function stopBoundary(text, stops) {
  let end = text.length;
  for (const stop of stops) {
    const index = text.indexOf(stop);
    if (index >= 0) end = Math.min(end, index);
  }
  if (end < text.length) return { end, matched: true };
  let hold = 0;
  for (const stop of stops) {
    for (let size = Math.min(text.length, stop.length - 1); size > hold; size--) {
      if (stop.startsWith(text.slice(-size))) {
        hold = size;
        break;
      }
    }
  }
  return { end: end - hold, matched: false };
}
function requestStopSequences(body) {
  const raw = body.stop;
  if (raw === void 0 || raw === null) return [];
  const values = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : void 0;
  if (!values || values.length > 4 || values.some((value) => typeof value !== "string")) {
    throw new Error("stop must be a string or an array of at most 4 strings");
  }
  return values.filter((value) => value.length > 0);
}
function truncateAtStop(text, stops) {
  if (!stops.length) return text;
  const boundary = stopBoundary(text, stops);
  return boundary.matched ? text.slice(0, boundary.end) : text;
}
const TOOL_CALL_ARGUMENT_FIELDS = ["arguments", "params", "input"];
function toolCallArguments(item) {
  const field = TOOL_CALL_ARGUMENT_FIELDS.find((key) => Object.hasOwn(item, key));
  return field ? item[field] : {};
}
function parseToolJson(source) {
  return JSON.parse(source, (_key, value) => {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new RangeError("Tool argument integer is not safe");
    }
    return value;
  });
}
function parseToolCalls(text, tools) {
  const calls = [];
  const seen = /* @__PURE__ */ new Set();
  let rejected = false;
  let declarationInvalid = false;
  let reason = "";
  let visible = "";
  let cursor = 0;
  for (const fence of toolFences(text)) {
    visible += text.slice(cursor, fence.start);
    cursor = fence.end;
    if (!fence.closed) {
      rejected = true;
      reason ||= "\u5DE5\u5177\u8C03\u7528\u4EE3\u7801\u56F4\u680F\u4E0D\u5B8C\u6574\u3002";
      continue;
    }
    let value;
    try {
      value = parseToolJson(fence.body);
    } catch (error) {
      rejected = true;
      reason ||= error instanceof RangeError ? "\u5DE5\u5177\u8C03\u7528\u5185\u5BB9\u5305\u542B\u65E0\u6CD5\u7CBE\u786E\u4F20\u9012\u7684\u6574\u6570\u3002" : "\u5DE5\u5177\u8C03\u7528\u5185\u5BB9\u4E0D\u662F\u5408\u6CD5 JSON\u3002";
      continue;
    }
    const batch = (0, import_doubao_tool_schema.isJsonObject)(value) && Array.isArray(value.calls) ? value.calls : void 0;
    if ((0, import_doubao_tool_schema.isJsonObject)(value) && Object.hasOwn(value, "calls") && !batch) {
      rejected = true;
      reason ||= "\u5DE5\u5177\u8C03\u7528\u6279\u6B21\u5FC5\u987B\u662F\u6570\u7EC4\u3002";
      continue;
    }
    const rows = batch ?? (Array.isArray(value) ? value : [value]);
    if (rows.length === 0) {
      rejected = true;
      reason ||= "\u5DE5\u5177\u8C03\u7528\u5217\u8868\u4E0D\u80FD\u4E3A\u7A7A\u3002";
      continue;
    }
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        rejected = true;
        reason ||= "\u5DE5\u5177\u8C03\u7528\u683C\u5F0F\u65E0\u6548\u3002";
        continue;
      }
      const item = row;
      const tool = typeof item.name === "string" ? tools.find((candidate) => candidate.type === "function" && candidate.function?.name === item.name) : void 0;
      if (!tool?.function?.name) {
        rejected = true;
        if (typeof item.name === "string") reason ||= "\u5DE5\u5177\u8C03\u7528\u4E0D\u5728\u672C\u8F6E\u58F0\u660E\u5217\u8868\u4E2D\u3002";
        else reason ||= "\u5DE5\u5177\u8C03\u7528\u7F3A\u5C11\u540D\u79F0\u3002";
        continue;
      }
      const args = toolCallArguments(row);
      let serialized;
      let parsedArgs = args;
      try {
        if (typeof args === "string") parsedArgs = parseToolJson(args);
      } catch (error) {
        rejected = true;
        reason ||= error instanceof RangeError ? `\u5DE5\u5177 ${tool.function.name} \u7684\u53C2\u6570\u5305\u542B\u65E0\u6CD5\u7CBE\u786E\u4F20\u9012\u7684\u6574\u6570\u3002` : `\u5DE5\u5177 ${tool.function.name} \u7684\u53C2\u6570\u4E0D\u662F\u5408\u6CD5 JSON\u3002`;
        continue;
      }
      if (!(0, import_doubao_tool_schema.isJsonObject)(parsedArgs)) {
        rejected = true;
        reason ||= `\u5DE5\u5177 ${tool.function.name} \u7684\u53C2\u6570\u5FC5\u987B\u662F JSON \u5BF9\u8C61\u3002`;
        continue;
      }
      try {
        serialized = JSON.stringify(parsedArgs, (_key, value2) => {
          if (typeof value2 === "number" && !Number.isFinite(value2)) throw new RangeError("Non-finite tool argument");
          return value2;
        });
      } catch {
        rejected = true;
        reason ||= `\u5DE5\u5177 ${tool.function.name} \u7684\u53C2\u6570\u65E0\u6CD5\u5E8F\u5217\u5316\u3002`;
        continue;
      }
      if (!serialized || serialized === "null") {
        rejected = true;
        reason ||= `\u5DE5\u5177 ${tool.function.name} \u7684\u53C2\u6570\u65E0\u6548\u3002`;
        continue;
      }
      const checked = (0, import_doubao_tool_schema.checkDeclaredSchema)(tool.function.parameters, parsedArgs);
      if (checked.declarationError !== void 0) {
        rejected = true;
        declarationInvalid = true;
        reason ||= `\u5DE5\u5177 ${tool.function.name} \u7684\u58F0\u660E\u65E0\u6548\uFF0C\u65E0\u6CD5\u6821\u9A8C\u53C2\u6570\u3002`;
        continue;
      }
      if (!checked.valid) {
        rejected = true;
        reason ||= `\u5DE5\u5177 ${tool.function.name} \u7684\u53C2\u6570\u4E0D\u7B26\u5408\u58F0\u660E\u3002`;
        continue;
      }
      const identity = tool.function.name + "\0" + (0, import_doubao_tool_schema.canonicalJson)(parsedArgs);
      if (seen.has(identity)) continue;
      seen.add(identity);
      calls.push({ id: "call_" + (0, import_node_crypto.randomUUID)(), name: tool.function.name, arguments: serialized });
    }
  }
  visible += text.slice(cursor);
  return { calls, text: visible, rejected, reason, ...declarationInvalid ? { declarationInvalid } : {} };
}
function recordedCallArguments(call) {
  const item = call;
  const raw = item.function?.arguments ?? item.arguments;
  if (typeof raw !== "string") return raw ?? {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
function imageDigest(images) {
  if (!images.length) return "";
  return "\0images:" + images.map((image) => (0, import_node_crypto.createHash)("sha256").update(image.mediaType).update("\0").update(image.data).digest("hex")).join(",");
}
function flattenMessages(body) {
  const choice = body.tool_choice;
  const mode = typeof choice === "object" && choice !== null ? choice.type : choice;
  if (choice != null && mode !== "auto" && mode !== "none") throw new Error("\u8C46\u5305\u5DE5\u4F5C\u4E0D\u652F\u6301\u6307\u5B9A\u5DE5\u5177\u8C03\u7528\u3002");
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  const tools = Array.isArray(body.tools) ? body.tools.filter((tool) => tool && typeof tool === "object") : [];
  const allImages = [];
  const messageImages = [];
  const hashLines = [];
  const callNames = /* @__PURE__ */ new Map();
  let outputCount = 0;
  const lines = messages.flatMap((message) => {
    if (!message || typeof message !== "object") return [];
    const row = message;
    const role = typeof row.role === "string" ? row.role : "user";
    const images = [];
    const content = textContentOf(row.content, images);
    allImages.push(...images);
    const append = (line) => {
      messageImages[outputCount++] = images;
      hashLines.push(line + imageDigest(images));
      return [line];
    };
    if (Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        if (!call || typeof call !== "object") continue;
        const item = call;
        const name = typeof item.function?.name === "string" ? item.function.name : typeof item.name === "string" ? item.name : void 0;
        if (typeof item.id === "string" && name) callNames.set(item.id, { name, arguments: recordedCallArguments(call) });
      }
    }
    if (role === "tool") {
      const id = typeof row.tool_call_id === "string" ? row.tool_call_id : "";
      const call = callNames.get(id);
      const name = call?.name ?? (typeof row.name === "string" ? row.name : "unknown");
      const header = { tool_call_id: id, name, ...call ? { arguments: call.arguments } : {} };
      return append(DOUBAO_TOOL_RESULT_MARKER + "\n" + JSON.stringify(header) + "\noutput:\n" + (content || (images.length ? "[\u56FE\u7247\u7ED3\u679C]" : "[\u7A7A\u7ED3\u679C]")));
    }
    if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
      const serialized = row.tool_calls.map((call) => typeof call === "object" && call !== null ? (0, import_doubao_tool_schema.canonicalJson)(call) : "").filter(Boolean).join("\n");
      return append(role + ":\n" + (content ? content + "\n" : "") + "[tool calls]\n" + serialized);
    }
    if (content || images.length) {
      return append(`${role}:
${content || "[\u56FE\u7247\u9644\u4EF6]"}`);
    }
    if (role === "assistant" || role === "system" || role === "developer") return append(role + ":\n[\u7A7A\u6D88\u606F]");
    return [];
  });
  return {
    prompt: lines.join("\n\n"),
    messageLines: lines,
    hashLines,
    messageImages,
    allImages,
    tools: mode === "none" ? [] : tools,
    ...typeof body.reasoning_effort === "string" ? { effort: body.reasoning_effort } : {},
    ...typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}
  };
}
function localSessionTitle(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const userMessages = messages.filter((message) => message && typeof message === "object" && message.role === "user");
  if (userMessages.length !== 1 || Array.isArray(body.tools) && body.tools.length > 0) return void 0;
  let source = "";
  let preserveCurrent = false;
  let titleBudget;
  let matched = false;
  for (const message of userMessages) {
    const raw = message.content;
    const content = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.filter((part) => part && typeof part === "object" && part.type === "text").map((part) => typeof part.text === "string" ? part.text : "").join("") : "";
    const piTitle = /^Title character budget:\s*(\d+)\s*\n+\s*User prompt:\s*\n([\s\S]*)$/u.exec(content.trim());
    if (piTitle) {
      const excerpt = piTitle[2] ?? "";
      const budget = Number(piTitle[1]);
      const end = excerpt.indexOf("\n\nAssistant response (if available):\n");
      const prompt = (end === -1 ? excerpt : excerpt.slice(0, end)).trim();
      if (prompt) {
        source = prompt;
        matched = true;
        titleBudget = Number.isSafeInteger(budget) && budget > 0 ? budget : void 0;
        break;
      }
    }
    const match = /^(?:Generate the session title from this JSON array of human messages|Update the session title from this JSON object):\s*([\s\S]*)$/u.exec(content.trim());
    if (!match) continue;
    matched = true;
    try {
      const payload = JSON.parse(match[1] ?? "");
      const update = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : void 0;
      if (typeof update?.currentTitle === "string" && update.currentTitle.trim()) {
        source = update.currentTitle;
        preserveCurrent = true;
      } else {
        const rows = Array.isArray(payload) ? payload : update?.messages;
        if (Array.isArray(rows)) {
          const first = rows.find((row) => row && typeof row === "object" && typeof row.text === "string" && row.text.trim());
          if (first) source = first.text;
        }
      }
    } catch {
    }
    if (source) break;
  }
  if (!matched) return void 0;
  const words = source.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/gu, "").replace(/[\u0000-\u001f\u007f-\u009f`]/gu, " ").trim().split(/\s+/u).slice(0, preserveCurrent ? void 0 : 5).join(" ");
  let title = "";
  let characterCount = 0;
  for (const character of words) {
    if (titleBudget !== void 0 && characterCount >= titleBudget) break;
    if (Buffer.byteLength(title + character, "utf8") > (preserveCurrent ? 80 : 40)) break;
    title += character;
    characterCount++;
  }
  return title.trim() || "\u65B0\u4F1A\u8BDD";
}
function chatBindingKey(req, body) {
  const key = req.headers["x-session-affinity"] ?? req.headers["session-id"] ?? req.headers.session_id ?? body.session_id ?? body.prompt_cache_key ?? req.headers["x-client-request-id"];
  if (typeof key === "string" && key.trim()) {
    return (0, import_node_crypto.createHash)("sha256").update(key.trim()).digest("hex");
  }
  return void 0;
}
function upstreamErrorCode(text) {
  try {
    const value = JSON.parse(text);
    const row = record(value);
    const code = Number(row?.error_code ?? row?.code ?? record(row?.error_details)?.error_code);
    return Number.isFinite(code) && code !== 0 ? code : void 0;
  } catch {
    return void 0;
  }
}
function conversationToolSignature(modelId, tools, requestMode) {
  return (0, import_doubao_conversations.conversationSignature)((0, import_doubao_tool_schema.canonicalJson)({
    model: modelId,
    requestMode,
    tools,
    ...tools.length ? { toolProtocol: DOUBAO_TOOL_PROTOCOL_VERSION } : {}
  }));
}
function createDoubaoWorkGateway(options = {}) {
  const browserDirectory = options.browserDirectory ?? "";
  let session = options.session;
  let accountError = "";
  let modelError = "";
  let roster = [];
  const catalogReads = /* @__PURE__ */ new WeakMap();
  const catalogWarnings = /* @__PURE__ */ new WeakMap();
  const currentError = () => accountError || modelError || session && catalogWarnings.get(session) || (session && !roster.length ? "\u8BF7\u5237\u65B0\u8C46\u5305\u5DE5\u4F5C\u6A21\u578B\u3002" : "");
  let loading;
  const persistedCookies = /* @__PURE__ */ new WeakMap();
  const bindings = /* @__PURE__ */ new Map();
  const conversations = new import_doubao_conversations.DoubaoConversationStore(browserDirectory, { warn: (message) => options.logger?.warn?.(message) });
  const chatLeases = /* @__PURE__ */ new Set();
  const activeRequests = /* @__PURE__ */ new Map();
  function publishedCatalog() {
    const accounts = options.chatAccounts?.(void 0, void 0, false);
    const limits = options.modelLimits?.(roster, accounts ? void 0 : session);
    if (!limits) return { models: roster, limits };
    const byId = /* @__PURE__ */ new Map();
    for (const model of accounts ? accounts.flatMap((account) => account.models) : roster) byId.set(model.id, model);
    const models = Array.from(limits.keys(), (id) => byId.get(id)).filter((model) => !!model);
    return { models, limits: accounts ? void 0 : limits };
  }
  function refreshAccountCatalog(account, signal, checked = false) {
    const request = readModels(account, signal, checked).then(async ({ models, warning }) => {
      await persistSessionIfChanged(account);
      signal?.throwIfAborted();
      const latest = catalogReads.get(account);
      if (latest && latest !== request) return latest;
      if (account === session) {
        roster = models;
        accountError = modelError = "";
      }
      if (warning) catalogWarnings.set(account, warning);
      else catalogWarnings.delete(account);
      options.onModelCatalog?.(account, models);
      return models;
    });
    catalogReads.set(account, request);
    return request;
  }
  async function persistSessionIfChanged(target) {
    const cookie = target.cookie;
    if (persistedCookies.get(target) === cookie) return;
    await options.onSessionChanged?.(target);
    persistedCookies.set(target, cookie);
  }
  async function status(signal, checkedSession = session) {
    if (!checkedSession) return { connected: false, userId: "", name: "", error: "" };
    const active = session;
    if (!persistedCookies.has(checkedSession)) persistedCookies.set(checkedSession, checkedSession.cookie);
    try {
      const identity = await responseIdentity(checkedSession, browserDirectory, signal);
      if (identity.userId !== checkedSession.userId) throw new Error("\u5F53\u524D\u8C46\u5305\u767B\u5F55\u8D26\u53F7\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
      await persistSessionIfChanged(checkedSession);
      if (session === active && !signal?.aborted) {
        if (checkedSession === active) accountError = "";
        return { connected: true, ...identity, error: checkedSession === active ? currentError() : "" };
      }
    } catch (error) {
      if (session === checkedSession && !signal?.aborted) accountError = (0, import_loopback.safeMessage)(error);
    }
    return { connected: false, userId: "", name: "", error: currentError() };
  }
  function startRefresh(signal, publish = false) {
    if (loading) return loading;
    const refreshingSession = session;
    if (!refreshingSession) throw new Error("\u8BF7\u5148\u5728\u63D2\u4EF6\u5185\u6DFB\u52A0\u8C46\u5305\u5DE5\u4F5C\u8D26\u53F7\u3002");
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const promise = loadModels(refreshingSession, requestSignal).then((models) => {
      if (publish && !controller.signal.aborted) options.onLoopbackRefresh?.();
      return models;
    }).catch((error) => {
      if (controller.signal.aborted) return roster;
      throw error;
    }).finally(() => {
      if (loading?.controller === controller) loading = void 0;
    });
    loading = { controller, promise };
    return loading;
  }
  async function refreshModels(signal) {
    return startRefresh(signal).promise;
  }
  async function loadModels(account, signal) {
    const others = options.chatAccounts?.(void 0, void 0, false)?.flatMap((candidate) => candidate.session === account || candidate.session.userId === account.userId ? [] : [candidate.session]) ?? [];
    for (const candidate of [account, ...others]) {
      let models;
      try {
        models = await refreshAccountCatalog(candidate, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof import_doubao_login.BrowserProfileCleanupError) throw error;
        if (candidate === account) modelError = (0, import_loopback.safeMessage)(error);
        continue;
      }
      signal.throwIfAborted();
      if (candidate !== account) options.onCatalogAccount?.(candidate);
      session = candidate;
      roster = models;
      accountError = modelError = "";
      return roster;
    }
    throw new Error(currentError() || "\u8C46\u5305\u6A21\u578B\u76EE\u5F55\u8BFB\u53D6\u5931\u8D25\u3002");
  }
  async function readAccountData(account, path, body, parentSignal) {
    if (!persistedCookies.has(account)) persistedCookies.set(account, account.cookie);
    const timeout = AbortSignal.timeout(18e3);
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
    const label = path === import_doubao_checkin.CAMPAIGN_PATH ? "\u7B7E\u5230\u6D3B\u52A8" : "\u79EF\u5206";
    try {
      const response = await directRequest(account, path, body, signal, browserDirectory);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {
        });
        throw new Error(`\u8C46\u5305${label}\u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${response.status}\uFF09\u3002`);
      }
      const text = await responseText(response);
      let payload;
      try {
        payload = record(JSON.parse(text));
      } catch {
        throw new Error(`\u8C46\u5305${label}\u54CD\u5E94\u65E0\u6CD5\u89E3\u6790\u3002`);
      }
      if (!payload) throw new Error(`\u8C46\u5305${label}\u54CD\u5E94\u7F3A\u5C11\u6570\u636E\u3002`);
      if (hasExplicitRisk(payload)) throw new Error(`\u8C46\u5305\u62D2\u7EDD\u4E86\u63D2\u4EF6${label}\u8BFB\u53D6\u8BF7\u6C42\uFF08710022004\uFF09\u3002\u8BF7\u5148\u5728\u8C46\u5305\u5B98\u7F51\u6838\u5BF9\u8D26\u53F7\u72B6\u6001\u3002`);
      const code = payload.code ?? payload.error_code ?? record(payload.data)?.error_code;
      if (code !== void 0 && ![0, 200].includes(nonnegativeNumber(code))) throw new Error(`\u8C46\u5305${label}\u8BF7\u6C42\u672A\u6210\u529F\u3002`);
      await persistSessionIfChanged(account);
      signal.throwIfAborted();
      return payload;
    } catch (error) {
      if (timeout.aborted && !(error instanceof import_doubao_login.BrowserProfileCleanupError)) throw new Error(`\u8C46\u5305${label}\u8BFB\u53D6\u8D85\u65F6\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002`);
      throw error;
    }
  }
  async function refreshQuota(account, signal) {
    const body = { product_line: "membership" };
    const summary = await readAccountData(account, QUOTA_PATH, body, signal);
    const detail = await readAccountData(account, QUOTA_DETAIL_PATH, body, signal);
    return parseQuota(summary, detail);
  }
  async function getDailyCheckin(account, signal) {
    const payload = await readAccountData(account, import_doubao_checkin.CAMPAIGN_PATH, { campaign_group_code: import_doubao_checkin.CAMPAIGN_GROUP }, signal);
    return (0, import_doubao_checkin.parseDailyCheckin)(payload);
  }
  async function readModels(account, signal, checked) {
    if (!checked) {
      const identity = await status(signal, account);
      signal?.throwIfAborted();
      if (!identity.connected) throw new Error(identity.error || "\u8C46\u5305\u767B\u5F55\u72B6\u6001\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
    }
    const response = await directRequest(account, MODELS_PATH, { language_code: "zh", bot_id: DEFAULT_BOT_ID }, signal, browserDirectory);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {
      });
      throw new Error(`\u8C46\u5305\u6A21\u578B\u76EE\u5F55\u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${response.status}\uFF09\u3002`);
    }
    const text = await responseText(response);
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("\u8C46\u5305\u6A21\u578B\u76EE\u5F55\u65E0\u6CD5\u89E3\u6790\uFF0C\u8BF7\u7A0D\u540E\u5237\u65B0\u6A21\u578B\u5217\u8868\u6216\u91CD\u65B0\u767B\u5F55\u3002");
    }
    if (hasExplicitRisk(payload)) throw new Error("\u8C46\u5305\u62D2\u7EDD\u4E86\u63D2\u4EF6\u5185\u5B98\u65B9\u9875\u9762\u7684\u6A21\u578B\u76EE\u5F55\u8BF7\u6C42\uFF08710022004\uFF09\u3002\u8BF7\u5148\u5728\u8C46\u5305\u5B98\u7F51\u6838\u5BF9\u8D26\u53F7\u72B6\u6001\u3002");
    const briefById = (known) => new Map(parseWorkModels(payload, false, known).map((model) => [model.id, model]));
    let ssrModels;
    try {
      const ssrPage = await directRequest(account, "/chat", void 0, signal, browserDirectory);
      if (!ssrPage.ok) {
        void ssrPage.body?.cancel().catch(() => {
        });
        throw new Error(`\u8C46\u5305\u5DE5\u4F5C\u9875\u9762\u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${ssrPage.status}\uFF09\u3002`);
      }
      const menu = parseSsrWorkModels(await responseText(ssrPage));
      if (!menu) throw new Error("\u8C46\u5305\u5DE5\u4F5C\u9875\u9762\u7F3A\u5C11\u6A21\u578B\u76EE\u5F55\u3002");
      ssrModels = menu;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof import_doubao_login.BrowserProfileCleanupError) throw error;
      const previous = account === session && roster.length ? roster : options.cachedModels?.(account) ?? [];
      const byId2 = briefById(previous);
      const cached = previous.filter((row) => row.pageOnly && !byId2.has(row.id));
      if (!byId2.size && !cached.length) throw error;
      const warning = cached.length ? "\u7F51\u9875\u4E13\u5C5E\u6A21\u578B\u6CBF\u7528\u7F13\u5B58\u3002" : "\u4EC5\u52A0\u8F7D\u4E86\u7B80\u8868\u3002";
      return { models: [...byId2.values(), ...cached], warning: (0, import_loopback.safeMessage)(error) + warning };
    }
    const byId = briefById(ssrModels);
    for (const ssr of ssrModels) {
      const model = byId.get(ssr.id);
      if (!model) {
        byId.set(ssr.id, { ...ssr, pageOnly: true });
        continue;
      }
      model.supportsImages ||= ssr.supportsImages;
      if (ssr.contextOptionsSource === "page") {
        model.contextWindow = ssr.contextWindow;
        model.maxContextWindow = ssr.maxContextWindow;
        model.defaultContextKey = ssr.defaultContextKey;
        model.contextLengthOptions = ssr.contextLengthOptions;
        if (Object.keys(ssr.modelExtraParams).length) model.modelExtraParams = ssr.modelExtraParams;
      }
      if (ssr.reasoningLevels.length) {
        model.reasoningLevels = ssr.reasoningLevels;
        model.defaultReasoningLevel = ssr.defaultReasoningLevel ?? ssr.reasoningLevels.find((level) => level.id === model.defaultReasoningLevel)?.id;
      }
    }
    if (!byId.size) throw new Error("\u8C46\u5305\u5F53\u524D\u8D26\u53F7\u6CA1\u6709\u53EF\u7528\u7684\u5DE5\u4F5C\u6A21\u578B\u3002");
    return { models: [...byId.values()] };
  }
  async function restoreModels(savedSession, signal) {
    if (!savedSession) return session ? refreshModels(signal) : roster;
    return refreshAccountCatalog(savedSession, signal);
  }
  function setSession(next, models = []) {
    loading?.controller.abort();
    loading = void 0;
    session = next;
    roster = models;
    accountError = "";
    modelError = "";
  }
  async function chatTarget(active, published, limits, input, key, needsImages, generations, signal) {
    signal.throwIfAborted();
    const changed = "\u8C46\u5305\u767B\u5F55\u72B6\u6001\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002";
    if (active !== session) throw new Error(changed);
    const generationOf = (account) => generations.get(account.userId) ?? conversations.accountGeneration(account.userId);
    if (!conversations.isAccountGenerationCurrent(active.userId, generationOf(active))) throw new Error("\u6B64\u8C46\u5305\u8D26\u53F7\u5DF2\u5220\u9664\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u8D26\u53F7\u540E\u91CD\u8BD5\u3002");
    const bound = key && (bindings.get(key) ?? conversations.owner(key));
    let contextError;
    const prepare = (account, models) => {
      const model = models.find((row) => row.id === published.id && row.requestMode === published.requestMode);
      if (!model) return;
      const enabled = options.modelLimits?.(models, account);
      const own = enabled?.get(model.id);
      if (enabled && !own) return;
      if (needsImages && !(own?.supportsImages ?? model.supportsImages)) return;
      if (!supportsEffort(model, own, input.effort)) return;
      const level = requestReasoningLevel(model, own, input.effort);
      if (level === void 0) return;
      const budget = contextBudget(model, own, input.maxTokens);
      try {
        assertPromptFitsContext(requestPromptText(input, budget.outputBudget), budget.contextWindow);
      } catch (error) {
        if (!(error instanceof DoubaoWorkRequestError && error.code === "CONTEXT_WINDOW_EXCEEDED")) throw error;
        contextError = error;
        return;
      }
      return { account, model, limits: own, level, ...budget, conversationGeneration: generationOf(account) };
    };
    const accounts = options.chatAccounts?.(published.id, bound, true, prepare);
    const choose = async () => {
      if (!accounts) {
        if (bound && bound !== active.userId) throw new DoubaoWorkRequestError("\u8BF7\u5207\u56DE\u6B64\u4F1A\u8BDD\u539F\u6765\u7684\u8C46\u5305\u8D26\u53F7\uFF0C\u6216\u65B0\u5EFA\u4F1A\u8BDD\u3002", "HISTORY_TRANSFER_REQUIRED", 422);
        if (!(await status(signal)).connected) throw new Error(changed);
        const generation = generationOf(active);
        if (!conversations.isAccountGenerationCurrent(active.userId, generation)) throw new Error("\u6B64\u8C46\u5305\u8D26\u53F7\u5DF2\u5220\u9664\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u8D26\u53F7\u540E\u91CD\u8BD5\u3002");
        if (needsImages && !(limits?.supportsImages ?? published.supportsImages)) throw new DoubaoWorkRequestError("\u5F53\u524D\u8C46\u5305\u5DE5\u4F5C\u6A21\u578B\u4E0D\u652F\u6301\u56FE\u7247\u8F93\u5165\uFF0C\u8BF7\u9009\u62E9\u652F\u6301\u56FE\u7247\u7684\u6A21\u578B\u3002", "UNSUPPORTED_IMAGE_INPUT", 422);
        const level = requestReasoningLevel(published, limits, input.effort);
        if (level === void 0) throw new DoubaoWorkRequestError("\u5F53\u524D\u8C46\u5305\u6A21\u578B\u6CA1\u6709\u53EF\u7528\u7684\u601D\u8003\u6863\u4F4D\uFF0C\u8BF7\u8C03\u6574\u6A21\u578B\u8BBE\u7F6E\u540E\u91CD\u8BD5\u3002", "UNSUPPORTED_REASONING", 422);
        const budget = contextBudget(published, limits, input.maxTokens);
        assertPromptFitsContext(requestPromptText(input, budget.outputBudget), budget.contextWindow);
        return { account: active, model: published, limits, level, ...budget, conversationGeneration: generation };
      }
      const currentCandidate = (account) => options.chatAccounts?.(published.id, account.userId, false, prepare)?.find((row) => row.session === account);
      for (const candidate of accounts) {
        const generation = generationOf(candidate.session);
        if (conversations.isAccountGenerationCurrent(candidate.session.userId, generation) === false) continue;
        if (candidate !== accounts[0] && !currentCandidate(candidate.session)) continue;
        const checked = await status(signal, candidate.session);
        signal.throwIfAborted();
        if (active !== session) throw new Error(changed);
        if (!checked.connected) {
          options.onAccountFailure?.(candidate.session, "authentication");
          continue;
        }
        if (conversations.isAccountGenerationCurrent(candidate.session.userId, generation) === false) continue;
        const current = currentCandidate(candidate.session);
        if (!current) continue;
        if (current.target) return current.target;
        let models = current.models;
        if (!models.length) {
          try {
            models = await refreshAccountCatalog(candidate.session, signal, true);
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof import_doubao_login.BrowserProfileCleanupError) throw error;
            continue;
          }
        }
        const target2 = prepare(candidate.session, models);
        if (target2) return target2;
      }
      if (contextError) throw contextError;
      if (bound) throw new DoubaoWorkRequestError("\u6B64\u4F1A\u8BDD\u7684\u8C46\u5305\u5DE5\u4F5C\u8D26\u53F7\u6216\u6A21\u578B\u5DF2\u4E0D\u53EF\u7528\uFF0C\u8BF7\u68C0\u67E5\u8D26\u53F7\u6216\u65B0\u5EFA\u4F1A\u8BDD\u3002", "HISTORY_TRANSFER_REQUIRED", 422);
      throw new DoubaoWorkRequestError("\u6CA1\u6709\u53EF\u7528\u7684\u8C46\u5305\u5DE5\u4F5C\u8D26\u53F7\u652F\u6301\u5F53\u524D\u6A21\u578B\u8BBE\u7F6E\u3002", "MODEL_UNAVAILABLE", 422);
    };
    const target = await choose();
    signal.throwIfAborted();
    if (session !== active) throw new Error(changed);
    if (accounts && !options.chatAccounts?.(published.id, target.account.userId, false)?.some((candidate) => candidate.session === target.account)) throw new Error(changed);
    return target;
  }
  const rememberChatBinding = async (key, target) => {
    if (!key) return;
    conversations.rememberOwner(key, target.account.userId, target.conversationGeneration);
    await conversations.flush();
    if (!conversations.isAccountGenerationCurrent(target.account.userId, target.conversationGeneration)) {
      throw new Error("\u6B64\u8C46\u5305\u8D26\u53F7\u5DF2\u5220\u9664\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u8D26\u53F7\u540E\u91CD\u8BD5\u3002");
    }
    bindings.delete(key);
    bindings.set(key, target.account.userId);
    if (bindings.size > MAX_CHAT_BINDINGS) bindings.delete(bindings.keys().next().value);
  };
  async function handle(req, res) {
    if (!(0, import_loopback.guardsPass)(req, res)) return;
    const route = (0, import_loopback.requestPathname)(req.url);
    if (req.method === "GET" && route === "/healthz") {
      (0, import_loopback.writeJson)(res, 200, { ok: true, source: "doubao-work", models: publishedCatalog().models.length });
      return;
    }
    if (req.method === "GET" && route === "/status") {
      const { connected, error } = await status();
      (0, import_loopback.writeJson)(res, 200, { connected, error });
      return;
    }
    if (req.method === "POST" && route === "/refresh-models") {
      try {
        const models = await refreshModels();
        if (models.length === 0) throw new Error("\u8C46\u5305\u5F53\u524D\u8D26\u53F7\u6CA1\u6709\u53EF\u7528\u7684\u5DE5\u4F5C\u6A21\u578B\u3002");
        const refreshed = await status();
        if (!refreshed.connected || roster !== models) throw new Error("\u8C46\u5305\u767B\u5F55\u72B6\u6001\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
        options.onLoopbackRefresh?.();
        (0, import_loopback.writeJson)(res, 200, { models: publishedCatalog().models });
      } catch (error) {
        (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", (0, import_loopback.safeMessage)(error));
      }
      return;
    }
    if (req.method === "GET" && (route === "/v1/models" || route === "/v1/models/")) {
      try {
        if (!session?.userId) throw new Error(currentError() || "\u8BF7\u5728\u9762\u677F\u4E2D\u6DFB\u52A0\u8C46\u5305\u5DE5\u4F5C\u8D26\u53F7\u3002");
        if (!roster.length || !(await status()).connected) await startRefresh(void 0, true).promise;
        if (!roster.length) throw new Error(currentError());
        (0, import_loopback.writeJson)(res, 200, { object: "list", data: publishedCatalog().models.map((model) => ({ id: model.id, object: "model", created: 0, owned_by: "doubao-work" })) });
      } catch (error) {
        (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", (0, import_loopback.safeMessage)(error));
      }
      return;
    }
    if (req.method === "POST" && route === "/v1/chat/completions") {
      if (!(0, import_loopback.isJsonContentType)(req)) {
        (0, import_loopback.writeOpenAIError)(res, 415, "unsupported_media_type", "Content-Type must be application/json");
        return;
      }
      let active = session;
      const requestGenerations = /* @__PURE__ */ new Map();
      const captureGeneration = (account2) => {
        if (account2 && !requestGenerations.has(account2.userId)) {
          requestGenerations.set(account2.userId, conversations.accountGeneration(account2.userId));
        }
      };
      captureGeneration(active);
      for (const candidate of options.chatAccounts?.(void 0, void 0, false) ?? []) captureGeneration(candidate.session);
      let body;
      try {
        body = JSON.parse((await (0, import_loopback.readRequestBody)(req, MAX_WORK_REQUEST_BYTES)).toString("utf8"));
      } catch (error) {
        if (error instanceof import_loopback.BodyTooLargeError) {
          (0, import_loopback.writeOpenAIError)(res, 413, "request_too_large", "Request body exceeds 300 MiB; reduce the images or compress them and retry.");
          return;
        }
        (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "body is not valid JSON");
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "body must be a JSON object");
        return;
      }
      let stopSequences;
      try {
        stopSequences = requestStopSequences(body);
      } catch (error) {
        (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", error instanceof Error ? error.message : "stop is invalid");
        return;
      }
      const localTitle = localSessionTitle(body);
      if (localTitle !== void 0) {
        const visibleTitle = truncateAtStop(localTitle, stopSequences);
        const completionId = `chatcmpl-${(0, import_node_crypto.randomUUID)()}`;
        const created = Math.floor(Date.now() / 1e3);
        const model = typeof body.model === "string" && body.model.trim() ? body.model : "doubao-work";
        if (body.stream !== false) {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
          res.write(openAiEvent(completionId, created, model, { role: "assistant" }));
          res.write(openAiEvent(completionId, created, model, { content: visibleTitle }));
          res.end(openAiEvent(completionId, created, model, {}, "stop") + "data: [DONE]\n\n");
        } else {
          (0, import_loopback.writeJson)(res, 200, { id: completionId, object: "chat.completion", created, model, choices: [{ index: 0, message: { role: "assistant", content: visibleTitle }, finish_reason: "stop" }] });
        }
        return;
      }
      const bridgeAbort = new AbortController();
      const chatKey = chatBindingKey(req, body);
      let ownedLease;
      const releaseLease = () => {
        if (!ownedLease) return;
        chatLeases.delete(ownedLease);
        ownedLease = void 0;
      };
      const abortRequest = () => {
        releaseLease();
        bridgeAbort.abort();
        req.removeListener("aborted", abortRequest);
        res.removeListener("close", abortRequest);
      };
      req.once("aborted", abortRequest);
      res.once("close", abortRequest);
      if (!active) {
        (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", "\u8BF7\u5728\u9762\u677F\u4E2D\u6DFB\u52A0\u8C46\u5305\u5DE5\u4F5C\u8D26\u53F7\u3002");
        return;
      }
      if (!roster.length) {
        const pending = startRefresh(void 0, true);
        try {
          await abortable(pending.promise, bridgeAbort.signal);
          if (!pending.controller.signal.aborted && session) active = session;
        } catch (error) {
          if (!bridgeAbort.signal.aborted && !res.destroyed) (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", (0, import_loopback.safeMessage)(error));
          return;
        }
      }
      if (bridgeAbort.signal.aborted || res.destroyed) return;
      if (session !== active) {
        (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", "\u8C46\u5305\u767B\u5F55\u72B6\u6001\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
        return;
      }
      if (roster.length === 0) {
        (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", currentError());
        return;
      }
      const modelId = typeof body.model === "string" ? body.model : "";
      const { models, limits } = publishedCatalog();
      const published = models.find((entry) => entry.id === modelId);
      if (!published) {
        (0, import_loopback.writeOpenAIError)(res, 404, "not_found", `model not in the Doubao Work directory: ${modelId}`);
        return;
      }
      if (!Array.isArray(body.messages)) {
        (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "messages are required");
        return;
      }
      let input;
      try {
        input = flattenMessages(body);
      } catch (error) {
        (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", error instanceof Error ? (0, import_loopback.safeMessage)(error) : "\u8BF7\u6C42\u5185\u5BB9\u4E0D\u53D7\u652F\u6301\u3002");
        return;
      }
      if (!input.prompt && input.allImages.length === 0) {
        (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "messages are required");
        return;
      }
      const requested = limits?.get(modelId);
      if (chatKey && chatLeases.has(chatKey)) {
        (0, import_loopback.writeOpenAIError)(res, 409, "session_busy", "\u6B64\u8C46\u5305\u4F1A\u8BDD\u6B63\u5728\u5904\u7406\u4E0A\u4E00\u6761\u8BF7\u6C42\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002");
        return;
      }
      if (chatKey) {
        chatLeases.add(chatKey);
        ownedLease = chatKey;
      }
      let account;
      let taskWorkspace;
      let taskResponderAbort;
      let taskResponderPromise;
      let taskStreamDone = false;
      try {
        let target;
        try {
          target = await chatTarget(active, published, requested, input, chatKey, input.allImages.length > 0, requestGenerations, bridgeAbort.signal);
        } catch (error) {
          const requestError = error instanceof DoubaoWorkRequestError;
          if (!res.destroyed) (0, import_loopback.writeOpenAIError)(res, requestError ? error.status : 503, requestError ? error.code.toLowerCase() : "upstream_unavailable", (0, import_loopback.safeMessage)(error));
          return;
        }
        if (bridgeAbort.signal.aborted || res.destroyed) return;
        account = target.account;
        const selected = target.account;
        const conversationGeneration = target.conversationGeneration;
        if (!conversations.isAccountGenerationCurrent(selected.userId, conversationGeneration)) {
          throw new Error("\u6B64\u8C46\u5305\u8D26\u53F7\u5DF2\u5220\u9664\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u8D26\u53F7\u540E\u91CD\u8BD5\u3002");
        }
        const requests = activeRequests.get(selected.userId) ?? /* @__PURE__ */ new Set();
        requests.add(bridgeAbort);
        activeRequests.set(selected.userId, requests);
        const model = target.model;
        if (model.requestMode === "task") taskWorkspace = await (0, import_promises.mkdtemp)((0, import_node_path.join)((0, import_node_os.tmpdir)(), "pi-doubao-task-"));
        const targetLimits = target.limits ?? requested;
        const level = target.level;
        const stream = body.stream !== false;
        const completionId = `chatcmpl-${(0, import_node_crypto.randomUUID)()}`;
        const created = Math.floor(Date.now() / 1e3);
        let answerText = "";
        let answerReasoning = "";
        let hasAnswer = false;
        const parseTools = input.tools.length > 0;
        let streamedText = "";
        let textBoundary = new StreamingToolTextBoundary();
        let correctionVisible;
        let replayPrefix;
        let replayOffset = 0;
        let replayMismatch = false;
        let attemptOutput = false;
        let stopReached = false;
        const sendDelta = (delta) => {
          if (!stream || res.destroyed || Object.keys(delta).length === 0) return;
          if (!res.headersSent) {
            res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
            res.write(openAiEvent(completionId, created, model.id, { role: "assistant" }));
          }
          const { role: _role, ...fields } = delta;
          if (Object.keys(fields).length > 0) {
            attemptOutput = true;
            res.write(openAiEvent(completionId, created, model.id, fields));
          }
        };
        const reconcileVisible = (visible) => {
          if (!visible) return "";
          if (replayMismatch) return visible;
          if (replayPrefix === void 0) return visible;
          let matched = 0;
          while (matched < visible.length && replayOffset < replayPrefix.length) {
            if (visible[matched] !== replayPrefix[replayOffset]) {
              replayMismatch = true;
              replayPrefix = void 0;
              return visible.slice(matched);
            }
            matched++;
            replayOffset++;
          }
          if (replayOffset < replayPrefix.length) return "";
          replayPrefix = void 0;
          return visible.slice(matched);
        };
        const sendVisible = (text) => {
          const content = reconcileVisible(text);
          if (!content) return;
          streamedText += content;
          sendDelta({ content });
        };
        const emit = (text, reasoning) => {
          hasAnswer ||= text.trim().length > 0;
          answerText += text;
          answerReasoning += reasoning;
          if (!stream) return;
          if (parseTools) {
            correctionVisible = (correctionVisible ?? "") + textBoundary.push(text);
            if (reasoning) sendDelta({ reasoning_content: reasoning });
            return;
          }
          sendDelta({ ...reasoning ? { reasoning_content: reasoning } : {}, ...text ? { content: text } : {} });
        };
        const requestCookie = sessionCookieValue(selected.cookie);
        const requestHashes = (0, import_doubao_conversations.conversationMessageHashes)(input.hashLines, requestCookie);
        const requestMode = model.requestMode ?? "chat";
        const signature = conversationToolSignature(model.id, input.tools, requestMode);
        let conversation = chatKey ? conversations.get(chatKey, selected.userId, conversationGeneration) : void 0;
        if (conversation && (conversation.requestMode ?? "task") !== requestMode) {
          if (chatKey) conversations.clearConversation(chatKey, selected.userId, conversationGeneration);
          conversation = void 0;
        }
        let incremental = false;
        if (conversation?.context && conversation.context.signature === signature && conversation.context.messageHashes.length > 0 && conversation.context.messageHashes.length < requestHashes.length && conversation.context.messageHashes.every((hash, index) => hash === requestHashes[index])) {
          incremental = true;
        }
        const previous = conversation;
        let clearContext = previous !== void 0 && !incremental;
        let prompt = incremental && previous?.context ? input.messageLines.slice(previous.context.messageHashes.length).join("\n\n") : input.prompt;
        let requestInput = { ...input, prompt, tools: incremental ? [] : input.tools };
        const contextWindow = target.contextWindow;
        const outputBudget = target.outputBudget;
        try {
          assertPromptFitsContext(requestPromptText(input, outputBudget), contextWindow);
          assertPromptFitsRequest(requestPromptText(requestInput, outputBudget));
        } catch (error) {
          if (error instanceof DoubaoWorkRequestError) {
            (0, import_loopback.writeOpenAIError)(res, error.status, error.code.toLowerCase(), error.message);
            return;
          }
          throw error;
        }
        const uploadImages = (images) => (0, import_doubao_image_input.uploadWorkImages)(images, {
          prepare: async () => {
            const response = await directRequest(selected, "/alice/resource/prepare_upload", { tenant_id: "5", scene_id: "5", resource_type: 2 }, bridgeAbort.signal, browserDirectory);
            if (!response.ok) {
              void response.body?.cancel().catch(() => {
              });
              throw new import_doubao_image_input.ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u51C6\u5907\u5931\u8D25\uFF08HTTP " + response.status + "\uFF09\u3002", "IMAGE_UPLOAD_FAILED", response.status);
            }
            try {
              return JSON.parse(await responseText(response));
            } catch {
              throw new import_doubao_image_input.ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u51C6\u5907\u54CD\u5E94\u65E0\u6548\u3002");
            }
          },
          fetch: globalThis.fetch,
          signal: bridgeAbort.signal,
          storageUserId: selected.userId,
          assertCurrent: () => {
            if (session !== active || bridgeAbort.signal.aborted) throw new Error("\u8C46\u5305\u767B\u5F55\u72B6\u6001\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u767B\u5F55\u3002");
          }
        });
        let uploadedImages = [];
        const requestImages = incremental && previous?.context ? input.messageImages.slice(previous.context.messageHashes.length).flat() : input.allImages;
        if (requestImages.length) {
          try {
            uploadedImages = await uploadImages(requestImages);
          } catch (error) {
            if (error instanceof import_doubao_image_input.ImageInputError) {
              (0, import_loopback.writeOpenAIError)(res, error.status, error.code.toLowerCase(), error.message);
              return;
            }
            throw error;
          }
        }
        try {
          await rememberChatBinding(chatKey, target);
        } catch (error) {
          if (!res.destroyed) (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", (0, import_loopback.safeMessage)(error));
          return;
        }
        if (conversation) {
          const { context: _context, ...cursor } = conversation;
          conversation = cursor;
          if (chatKey) conversations.set(chatKey, selected.userId, cursor, conversationGeneration);
        }
        const updateConversation = (payload, task) => {
          if (task?.delegated) return;
          const updated = (0, import_doubao_conversations.conversationMetadata)(conversation, payload, task !== void 0, requestMode);
          if (!updated?.conversationId) return;
          if (conversation && JSON.stringify(conversation) === JSON.stringify(updated)) return;
          conversation = updated;
          if (chatKey) conversations.set(chatKey, selected.userId, updated, conversationGeneration);
        };
        let tasks = /* @__PURE__ */ new Map();
        let state = newBlockState();
        let questionAsked = false;
        let questionText = "";
        let accepted = false;
        let receivedAcceptance = false;
        let activeReader;
        let taskInterrupted = false;
        let taskLocalCalls = [];
        const readStream = async (response, task) => {
          if ([401, 403, 429].includes(response.status)) {
            options.onAccountFailure?.(selected, response.status === 429 ? "rate_limit" : "authentication", response.headers.get("retry-after"));
          }
          const parser = new import_doubao_sse.DoubaoFrameParser(import_doubao_sse.MAX_RESPONSE_BYTES);
          if (task) {
            state.reply.startAnswer();
            state.reply = new import_doubao_sse.ReplyText(task.delegated ? void 0 : state.reply);
          }
          let ended = false;
          let stopBuffer = "";
          const emitText = (text, reasoning) => {
            if (task?.delegated) {
              emit("", text + reasoning);
              return false;
            }
            if (parseTools) {
              emit(text, reasoning);
              return false;
            }
            if (!stopSequences.length) {
              emit(text, reasoning);
              return false;
            }
            if (!text) {
              if (reasoning) emit("", reasoning);
              return false;
            }
            const candidate = stopBuffer + text;
            const boundary = stopBoundary(candidate, stopSequences);
            const visible = candidate.slice(0, boundary.end);
            stopBuffer = boundary.matched ? "" : candidate.slice(boundary.end);
            if (visible || reasoning) emit(visible, reasoning);
            if (!boundary.matched) return false;
            stopReached = true;
            hasAnswer = true;
            taskResponderAbort?.abort();
            return true;
          };
          const consume = (chunk, final = false) => {
            for (const frame of parser.push(chunk, final)) {
              if (frame.event === "SSE_ACK" || frame.event === "STREAM_MSG_NOTIFY" || frame.event === "FULL_MSG_NOTIFY") {
                try {
                  const payload = frame.data ? JSON.parse(frame.data) : void 0;
                  if (frame.event === "SSE_ACK") receivedAcceptance = true;
                  if (payload && typeof payload === "object") updateConversation(payload, task);
                } catch {
                }
              }
              const result = contentFromFrame(frame, state, tasks, task !== void 0);
              if (tasks.size && requestMode === "chat" && input.tools.length) {
                throw new TaskLocalCommandError("\u8C46\u5305\u542F\u52A8\u4E86\u4E91\u7AEF\u5DE5\u4F5C\u4EFB\u52A1\uFF0C\u8BF7\u91CD\u8BD5\u5E76\u8981\u6C42\u6A21\u578B\u4F7F\u7528\u672C\u673A\u5DE5\u5177\u3002");
              }
              if (emitText(result.text, result.reasoning)) {
                ended = true;
                return;
              }
              if (result.question) {
                let visibleQuestion = result.question;
                if (stopSequences.length) {
                  const previousBuffer = stopBuffer;
                  const separator = !parseTools && hasAnswer ? "\n\n" : "";
                  const candidate = previousBuffer + separator + result.question;
                  const boundary = stopBoundary(candidate, stopSequences);
                  const previousLength = Math.min(previousBuffer.length, boundary.end);
                  if (previousLength) emit(previousBuffer.slice(0, previousLength), "");
                  visibleQuestion = candidate.slice(previousBuffer.length, boundary.end);
                  stopBuffer = boundary.matched ? "" : candidate.slice(boundary.end);
                  if (!boundary.matched && stopBuffer) {
                    visibleQuestion += stopBuffer;
                    stopBuffer = "";
                  }
                  if (boundary.matched) {
                    stopReached = true;
                    hasAnswer = true;
                    taskResponderAbort?.abort();
                  }
                } else if (!parseTools && hasAnswer) {
                  visibleQuestion = "\n\n" + visibleQuestion;
                }
                questionAsked = true;
                tasks.clear();
                questionText = visibleQuestion;
                hasAnswer = true;
                if (stream && visibleQuestion) sendVisible(questionText);
                if (stopReached) {
                  ended = true;
                  return;
                }
              }
              if (result.ended) {
                ended = true;
                return;
              }
            }
          };
          const reader = response.body?.getReader();
          if (!reader) throw new Error("\u8C46\u5305\u5DE5\u4F5C\u8BF7\u6C42\u6CA1\u6709\u8FD4\u56DE\u54CD\u5E94\u6D41\u3002");
          activeReader = reader;
          const decoder = new TextDecoder();
          let totalBytes = 0;
          let complete = false;
          let streaming = false;
          let detail = "";
          try {
            while (!taskInterrupted) {
              const { value, done } = await reader.read();
              if (taskInterrupted) break;
              if (value) totalBytes += value.byteLength;
              if (totalBytes > import_doubao_sse.MAX_RESPONSE_BYTES) throw new Error("\u8C46\u5305\u54CD\u5E94\u8D85\u8FC7 8 MiB\u3002");
              const chunk = decoder.decode(value, { stream: !done });
              if (!streaming && !detail) {
                const first = chunk.trimStart();
                if (!first && !done) continue;
                streaming = response.status === 200 && !first.startsWith("{");
              }
              if (!streaming) detail += chunk;
              else consume(chunk);
              if (ended) break;
              if (done) {
                complete = true;
                const tail = decoder.decode();
                if (streaming && tail) consume(tail);
                else if (!streaming) detail += tail;
                break;
              }
            }
          } finally {
            activeReader = void 0;
            if (!complete) await reader.cancel().catch(() => {
            });
            reader.releaseLock();
          }
          if (taskInterrupted) return true;
          if (!streaming) {
            if (textHasExplicitRisk(detail)) throw restrictedRequest();
            const code = upstreamErrorCode(detail);
            if (code === 710020202) throw new Error("\u8C46\u5305\u4F1A\u8BDD\u5DF2\u5931\u6548\uFF08\u4E0A\u6E38\u9519\u8BEF\u7801 710020202\uFF09\u3002");
            if (code === 710020702) throw rejectedWorkRequest();
            if (response.status === 200) throw new Error(detail ? "\u8C46\u5305\u5DE5\u4F5C\u8BF7\u6C42\u8FD4\u56DE\u4E86\u975E\u6D41\u5F0F\u54CD\u5E94\u3002" : "\u8C46\u5305\u5DE5\u4F5C\u8BF7\u6C42\u6CA1\u6709\u8FD4\u56DE\u6709\u6548\u5185\u5BB9\u3002");
            const message = "\u8C46\u5305\u5DE5\u4F5C\u8BF7\u6C42\u672A\u6210\u529F\u3002";
            if (accepted) throw new Error(message);
            (0, import_loopback.writeOpenAIError)(res, response.status >= 400 ? response.status : 502, "upstream_error", message);
            return false;
          }
          if (!ended && !stopReached) consume("", true);
          if (!stopReached && stopBuffer) {
            emit(stopBuffer, "");
            stopBuffer = "";
          }
          if (!ended) throw new Error("\u8C46\u5305\u5DE5\u4F5C\u6D41\u63D0\u524D\u7ED3\u675F\uFF0C\u672A\u6536\u5230\u5B8C\u6574\u56DE\u590D\u3002");
          return true;
        };
        let retriedFresh = false;
        let toolCorrectionUsed = false;
        let correctionRound = false;
        for (; ; ) {
          try {
            attemptOutput = false;
            receivedAcceptance = false;
            taskResponderAbort?.abort();
            if (taskResponderPromise) await taskResponderPromise;
            taskResponderPromise = void 0;
            taskInterrupted = false;
            taskStreamDone = false;
            taskLocalCalls = [];
            const body2 = chatBody(
              requestInput,
              model,
              targetLimits,
              level,
              conversation,
              clearContext,
              uploadedImages,
              requestMode,
              taskWorkspace,
              selected.query.device_id,
              selected.query.aid
            );
            const response = await chatResponse(selected, import_doubao_sse.CHAT_PATH, body2, bridgeAbort.signal);
            accepted = response.status === 200;
            if (requestMode === "task" && accepted) {
              const uniqueKey = record(body2.option)?.unique_key;
              if (typeof uniqueKey !== "string" || !uniqueKey) throw new Error("\u8C46\u5305\u672C\u673A\u4EFB\u52A1\u7F3A\u5C11\u4F1A\u8BDD\u63E1\u624B\u6807\u8BC6\u3002");
              taskResponderAbort = new AbortController();
              const responderSignal = AbortSignal.any([bridgeAbort.signal, taskResponderAbort.signal]);
              taskResponderPromise = taskLocalResponder(selected, uniqueKey, taskWorkspace, input.tools, responderSignal, () => taskStreamDone, browserDirectory).then((result) => ({ result }), (error) => ({ error }));
              void taskResponderPromise.then((outcome) => {
                if ("error" in outcome || outcome.result?.error || outcome.result?.calls.length) {
                  taskInterrupted = true;
                  void activeReader?.cancel().catch(() => {
                  });
                }
              });
            }
            if (!await readStream(response)) return;
            if (stopReached) {
              taskResponderAbort?.abort();
              taskStreamDone = true;
            } else if (!taskInterrupted) {
              for (const [taskId, task] of tasks) {
                bridgeAbort.signal.throwIfAborted();
                const body3 = { task_id: taskId, seq_start: 0, append_scene: task.appendScene, ext: {} };
                const next = await chatResponse(selected, import_doubao_sse.ASYNC_STREAM_PATH, body3, bridgeAbort.signal);
                if (!await readStream(next, task)) return;
                if (taskInterrupted) break;
              }
            }
            taskStreamDone = true;
            if (taskResponderPromise) {
              const outcome = await taskResponderPromise;
              if (!stopReached) {
                if ("error" in outcome) throw outcome.error;
                if (outcome.result?.error) throw new TaskLocalCommandError(outcome.result.error);
                if (outcome.result?.calls.length) {
                  taskLocalCalls = outcome.result.calls;
                  hasAnswer = true;
                }
              }
            }
            if (!hasAnswer) throw new Error("\u8C46\u5305\u5DE5\u4F5C\u6CA1\u6709\u8FD4\u56DE\u6709\u6548\u5185\u5BB9\u3002");
            let parsedTools;
            if (stopReached) {
              const visible = parseTools ? questionAsked ? questionText : stream ? streamedText : parseToolCalls(answerText, input.tools).text : answerText + (questionAsked ? questionText : "");
              parsedTools = { calls: [], text: visible, rejected: false, reason: "" };
            } else if (questionAsked) {
              const text = parseTools ? questionText : answerText + questionText;
              parsedTools = { calls: [], text, rejected: false, reason: "" };
            } else if (taskLocalCalls.length || !parseTools || !answerText.includes(DOUBAO_TOOL_FENCE_LANGUAGE)) {
              parsedTools = { calls: taskLocalCalls, text: answerText, rejected: false, reason: "" };
            } else {
              parsedTools = parseToolCalls(answerText, input.tools);
            }
            if (!stopReached && parseTools && stopSequences.length && !questionAsked && !parsedTools.rejected) {
              const visible = truncateAtStop(parsedTools.text, stopSequences);
              if (visible !== parsedTools.text) {
                stopReached = true;
                hasAnswer = true;
                taskResponderAbort?.abort();
                parsedTools = { ...parsedTools, calls: [], text: visible };
              }
            }
            if (correctionRound && parsedTools.calls.length > 1) {
              parsedTools = { calls: [], text: parsedTools.text, rejected: true, reason: "\u7EA0\u6B63\u8F6E\u53EA\u5141\u8BB8\u8F93\u51FA\u4E00\u4E2A\u5DE5\u5177\u8C03\u7528\u3002" };
            }
            if (parsedTools.rejected) {
              if (!toolCorrectionUsed && !parsedTools.declarationInvalid) {
                toolCorrectionUsed = true;
                correctionRound = true;
                prompt = input.prompt + "\n\n\u4E0A\u4E00\u8F6E\u5DE5\u5177\u8C03\u7528\u672A\u6267\u884C\uFF1A" + parsedTools.reason + " \u8BF7\u4E25\u683C\u9075\u5B88\u672C\u8F6E\u5B8C\u6574 schema\uFF0C\u4FEE\u6B63\u5DE5\u5177\u8C03\u7528\u540E\u53EA\u8F93\u51FA\u4E00\u4E2A\u5DF2\u58F0\u660E\u5DE5\u5177\u8C03\u7528\u3002";
                requestInput = { ...input, prompt, tools: input.tools };
                clearContext = conversation !== void 0;
                assertPromptFitsContext(requestPromptText(requestInput, outputBudget), contextWindow);
                assertPromptFitsRequest(requestPromptText(requestInput, outputBudget));
                if (incremental) uploadedImages = await uploadImages(input.allImages);
                incremental = false;
                tasks = /* @__PURE__ */ new Map();
                state = newBlockState();
                questionAsked = false;
                questionText = "";
                answerText = "";
                answerReasoning = "";
                hasAnswer = false;
                accepted = false;
                textBoundary = new StreamingToolTextBoundary();
                correctionVisible = "";
                replayPrefix = void 0;
                replayOffset = 0;
                replayMismatch = false;
                continue;
              }
              throw new Error(parsedTools.reason || "\u8C46\u5305\u8FD4\u56DE\u4E86\u65E0\u6548\u5DE5\u5177\u8C03\u7528\u3002");
            }
            if (stream && parseTools && !questionAsked) {
              const prefix = (correctionVisible ?? "") + textBoundary.finish();
              sendVisible(stopReached || parsedTools.text.startsWith(prefix) ? parsedTools.text : prefix);
            }
            const finalText = stream && parseTools ? streamedText : parsedTools.text;
            if (conversation?.conversationId) {
              const toolCalls = parsedTools.calls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments }
              }));
              const assistantMessage = {
                role: "assistant",
                content: finalText,
                ...toolCalls.length ? { tool_calls: toolCalls } : {}
              };
              const assistantLines = flattenMessages({ messages: [assistantMessage] }).hashLines;
              const completedHashes = (0, import_doubao_conversations.conversationMessageHashes)([...input.hashLines, ...assistantLines], requestCookie);
              const completed = {
                ...conversation,
                requestMode,
                ...!stopReached && !toolCorrectionUsed && completedHashes.length <= import_doubao_conversations.MAX_CONVERSATION_MESSAGES ? { context: { signature, messageHashes: completedHashes } } : {}
              };
              if (chatKey) conversations.set(chatKey, selected.userId, completed, conversationGeneration);
            }
            await conversations.flush();
            if (stream) {
              if (!res.destroyed) {
                if (parseTools) {
                  if (!res.headersSent) sendDelta({ role: "assistant" });
                  if (parsedTools.calls.length) {
                    for (const [index, call] of parsedTools.calls.entries()) {
                      res.write(openAiEvent(completionId, created, model.id, { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }] }));
                    }
                    res.end(openAiEvent(completionId, created, model.id, {}, "tool_calls") + "data: [DONE]\n\n");
                  } else {
                    res.end(openAiEvent(completionId, created, model.id, {}, "stop") + "data: [DONE]\n\n");
                  }
                } else {
                  res.write(openAiEvent(completionId, created, model.id, {}, "stop"));
                  res.end("data: [DONE]\n\n");
                }
              }
            } else {
              (0, import_loopback.writeJson)(res, 200, { id: completionId, object: "chat.completion", created, model: model.id, choices: [{ index: 0, message: { role: "assistant", content: finalText, ...answerReasoning ? { reasoning_content: answerReasoning } : {}, ...parsedTools.calls.length ? { tool_calls: parsedTools.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) } : {} }, finish_reason: parsedTools.calls.length ? "tool_calls" : "stop" }] });
            }
            break;
          } catch (error) {
            const message = error instanceof Error ? (0, import_loopback.safeMessage)(error) : "\u8C46\u5305\u5DE5\u4F5C\u8BF7\u6C42\u5931\u8D25\u3002";
            if (!retriedFresh && previous !== void 0 && !attemptOutput && !hasAnswer && !res.destroyed && tasks.size === 0 && !receivedAcceptance && message.includes("710020202")) {
              if (requestPromptText(input, outputBudget).length > DOUBAO_PROMPT_MAX_CHARS) {
                (0, import_loopback.writeOpenAIError)(res, 413, "request_too_long", `\u8C46\u5305\u5DE5\u4F5C\u5355\u6B21\u8BF7\u6C42\u6587\u672C\u8D85\u8FC7 ${DOUBAO_PROMPT_MAX_CHARS} \u4E2A\u5B57\u7B26\uFF0C\u8BF7\u7CBE\u7B80\u5F53\u524D\u6D88\u606F\u6216\u5DE5\u5177\u5B9A\u4E49\u540E\u91CD\u8BD5\u3002`);
                break;
              }
              try {
                uploadedImages = await uploadImages(input.allImages);
              } catch (uploadError) {
                if (uploadError instanceof import_doubao_image_input.ImageInputError) {
                  (0, import_loopback.writeOpenAIError)(res, uploadError.status, uploadError.code.toLowerCase(), uploadError.message);
                  break;
                }
                throw uploadError;
              }
              retriedFresh = true;
              if (chatKey) conversations.clearConversation(chatKey, selected.userId, conversationGeneration);
              conversation = void 0;
              const rebuildFullTranscript = incremental;
              incremental = false;
              clearContext = false;
              if (rebuildFullTranscript) {
                prompt = input.prompt;
                requestInput = { ...input };
              }
              tasks = /* @__PURE__ */ new Map();
              state = newBlockState();
              questionAsked = false;
              questionText = "";
              answerText = "";
              answerReasoning = "";
              hasAnswer = false;
              accepted = false;
              textBoundary = new StreamingToolTextBoundary();
              correctionVisible = correctionRound ? "" : void 0;
              replayPrefix = streamedText;
              replayOffset = 0;
              replayMismatch = false;
              continue;
            }
            if (res.headersSent) {
              if (!res.destroyed) {
                res.write(`data: ${JSON.stringify({ error: { message, type: error instanceof TaskLocalCommandError ? "invalid_request_error" : "upstream_error" } })}

`);
                res.end();
              }
            } else if (error instanceof DoubaoWorkRequestError) {
              (0, import_loopback.writeOpenAIError)(res, error.status, error.code.toLowerCase(), message);
            } else if (error instanceof TaskLocalCommandError) {
              (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", message);
            } else if (accepted) {
              (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", message);
            } else (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", message);
            break;
          }
        }
      } finally {
        taskStreamDone = true;
        taskResponderAbort?.abort();
        if (taskResponderPromise) await taskResponderPromise;
        abortRequest();
        if (account) {
          const requests = activeRequests.get(account.userId);
          requests?.delete(bridgeAbort);
          if (requests?.size === 0) activeRequests.delete(account.userId);
        }
        if (account) await persistSessionIfChanged(account).catch(() => {
        });
        await conversations.flush().catch(() => {
        });
        if (taskWorkspace) await (0, import_promises.rm)(taskWorkspace, { recursive: true, force: true }).catch(() => {
        });
      }
      return;
    }
    (0, import_loopback.writeOpenAIError)(res, 404, "not_found", `no such route: ${req.method} ${route}`);
  }
  const server = (0, import_loopback.createLoopbackServer)({ port: options.port, label: "doubao work gateway", handle, logger: { warn: (...args) => options.logger?.warn?.(...args) } });
  return {
    ready: server.ready,
    baseUrl: server.baseUrl,
    port: server.port,
    status,
    refreshModels,
    refreshQuota,
    getDailyCheckin,
    restoreModels,
    setSession,
    async forgetConversationAccount(userId, saveAccounts) {
      await conversations.forgetAccount(userId, saveAccounts);
      for (const [key, owner] of bindings) if (owner === userId) bindings.delete(key);
      for (const controller of activeRequests.get(userId) ?? []) controller.abort();
      activeRequests.delete(userId);
    },
    models: (requested) => requested && requested !== session && requested.userId !== session?.userId ? options.chatAccounts?.(void 0, void 0, false)?.find((candidate) => candidate.session === requested || candidate.session.userId === requested.userId)?.models ?? [] : roster,
    modelsLoading: () => loading !== void 0,
    error: () => currentError() || options.chatAccounts?.(void 0, void 0, false)?.map((row) => catalogWarnings.get(row.session)).find(Boolean) || "",
    async close() {
      setSession();
      await server.close();
      await conversations.flush().catch(() => {
      });
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEFAULT_DOUBAO_OUTPUT_BUDGET,
  DOUBAO_PROMPT_MAX_CHARS,
  DOUBAO_THINKING_LEVELS,
  createDoubaoWorkGateway
});
