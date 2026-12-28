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
var trae_upstream_exports = {};
__export(trae_upstream_exports, {
  TRAE_CHECKIN_CLAIM_PATH: () => TRAE_CHECKIN_CLAIM_PATH,
  TRAE_CHECKIN_DEVICE_CLAIMED: () => TRAE_CHECKIN_DEVICE_CLAIMED,
  TRAE_CHECKIN_STATUS_PATH: () => TRAE_CHECKIN_STATUS_PATH,
  TRAE_PAY_STATUS_PATH: () => TRAE_PAY_STATUS_PATH,
  TRAE_USAGE_PATH: () => TRAE_USAGE_PATH,
  TraeSoloUpstreamClient: () => TraeSoloUpstreamClient,
  classifyTraeUpstreamError: () => classifyTraeUpstreamError,
  mergeTraeDirectory: () => mergeTraeDirectory,
  prepareSoloBody: () => prepareSoloBody,
  traeVariantFor: () => traeVariantFor
});
module.exports = __toCommonJS(trae_upstream_exports);
var import_node_crypto = require("node:crypto");
var import_trae_discovery = require("./trae-discovery");
var import_upstream = require("./upstream");
var import_source_login = require("./source-login");
var import_upstream_errors = require("./upstream-errors");
const REGION_GATEWAYS = {
  cn: {
    chat: "https://trae-api-cn.mchost.guru",
    remote: "https://solo.trae.cn/api/remote/v1",
    pay: "https://api.trae.cn"
  },
  ai: {
    chat: "https://coresg-normal.trae.ai",
    remote: "https://coresg-normal.trae.ai/api/remote/v1",
    pay: "https://growsg-normal.trae.ai"
  }
};
const TRAE_SOLO_FUNCTION = "solo_work_lite";
const TRAE_MODEL_FUNCTION = "solo_agent";
const TRAE_DIRECTORY_FUNCTIONS = {
  cn: ["solo_work_remote", TRAE_SOLO_FUNCTION, "solo_agent_remote", "chat_v3", "solo_coder", TRAE_MODEL_FUNCTION],
  ai: ["solo_work_remote", TRAE_SOLO_FUNCTION, "solo_agent_remote", "chat_v3", TRAE_MODEL_FUNCTION]
};
const TRAE_SOLO_CHAT_PATH = "/api/agent/v3/llm_utils_chat";
const TRAE_SOLO_MODELS_PATH = "/api/ide/v1/get_detail_param";
const TRAE_MAX_CONTEXT_WINDOW = 1e6;
const TRAE_REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];
const TRAE_WIRE_EFFORTS = {
  minimal: "high",
  low: "light",
  medium: "high",
  high: "high",
  xhigh: "extra_high"
};
function traeWireEffort(requested, capability) {
  if (capability === void 0) return requested;
  const level = TRAE_REASONING_EFFORTS.find((entry) => entry === requested);
  if (level === void 0 || !capability.supported.includes(level)) return void 0;
  return TRAE_WIRE_EFFORTS[level];
}
const TRAE_HOST_FROM_WIRE = {
  light: "low",
  high: "high",
  extra_high: "xhigh"
};
function asTraeEffort(value) {
  if (typeof value !== "string") return void 0;
  if (TRAE_REASONING_EFFORTS.includes(value)) return value;
  return TRAE_HOST_FROM_WIRE[value];
}
function parseTraeReasoningCapability(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
  const record = value;
  const config = typeof record["reasoning_effort_config"] === "object" && record["reasoning_effort_config"] !== null && !Array.isArray(record["reasoning_effort_config"]) ? record["reasoning_effort_config"] : void 0;
  const rawOptions = [
    ...Array.isArray(record["reasoning_effort_options"]) ? record["reasoning_effort_options"] : [],
    ...Array.isArray(config?.["options"]) ? config["options"] : []
  ];
  const supported = [];
  for (const item of rawOptions) {
    const effort = asTraeEffort(item);
    if (effort !== void 0 && !supported.includes(effort)) supported.push(effort);
  }
  const defaultEffort = asTraeEffort(record["default_reasoning_effort"] ?? config?.["default_level"]);
  const resolvedDefault = defaultEffort !== void 0 && supported.includes(defaultEffort) ? defaultEffort : void 0;
  if (supported.length === 0) return void 0;
  return { supported, ...resolvedDefault === void 0 ? {} : { defaultEffort: resolvedDefault } };
}
function collectTraeRemoteModels(groups) {
  const byId = /* @__PURE__ */ new Map();
  for (const group of groups) {
    if (typeof group !== "object" || group === null) continue;
    const entry = group;
    if (entry["function"] !== TRAE_MODEL_FUNCTION) continue;
    const models = entry["models"];
    if (!Array.isArray(models)) continue;
    for (const raw of models) {
      if (typeof raw !== "object" || raw === null) continue;
      const record = raw;
      const id = typeof record["name"] === "string" ? record["name"].trim() : "";
      if (id === "" || record["config_source"] !== 1 || byId.has(id)) continue;
      const context = typeof record["context_window_tokens"] === "object" && record["context_window_tokens"] !== null ? record["context_window_tokens"] : {};
      const variant = {
        function: TRAE_MODEL_FUNCTION,
        contextWindow: finitePositive(context["dev"]),
        maxContextWindow: finitePositive(context["max"])
      };
      byId.set(id, {
        id,
        name: typeof record["display_name"] === "string" && record["display_name"] !== "" ? record["display_name"] : id,
        reasoning: parseTraeReasoningCapability(record),
        supportsImages: record["multimodal"] === true,
        ...wireModelFeatures(record["features"]),
        ...variant,
        variants: [variant]
      });
    }
  }
  return [...byId.values()];
}
const TRAE_VERSION_CODE_FALLBACK = "20260716";
function normalizeTraeVersionCode(buildVersion) {
  if (buildVersion === void 0 || buildVersion.trim() === "") return TRAE_VERSION_CODE_FALLBACK;
  const trimmed = buildVersion.trim();
  return /^\d+$/.test(trimmed) ? trimmed : TRAE_VERSION_CODE_FALLBACK;
}
function traeEndpoint(baseUrl, path) {
  return `${baseUrl.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
}
function traeIdentityHeaders(identity) {
  return {
    "x-machine-id": identity.machineId,
    "x-device-id": identity.deviceId,
    "x-device-type": identity.platform === "darwin" ? "mac" : identity.platform === "win32" ? "windows" : identity.platform,
    ...identity.deviceBrand === void 0 ? {} : { "x-device-brand": identity.deviceBrand },
    ...identity.deviceCpu === void 0 ? {} : { "x-device-cpu": identity.deviceCpu },
    ...identity.osVersion === void 0 ? {} : { "x-os-version": identity.osVersion },
    ...identity.appVersion === void 0 ? {} : { "x-app-version": identity.appVersion, "x-ide-version": identity.appVersion },
    "x-ide-version-type": "stable"
  };
}
function buildTraeHeaders(credential, identity) {
  const requestId = (0, import_node_crypto.randomUUID)();
  const traceId = requestId.replaceAll("-", "").slice(0, 32);
  return {
    "Authorization": `Cloud-IDE-JWT ${credential.accessToken}`,
    "X-Ide-Token": credential.accessToken,
    "x-plugin-channel": "icube-ai",
    "User-Agent": `Trae/${identity.appVersion ?? identity.buildVersion ?? "unknown"}`,
    "x-app-id": "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
    ...traeIdentityHeaders(identity),
    // The upstream binds these as numbers; a dotted build string is rejected.
    "x-app-version-code": normalizeTraeVersionCode(identity.buildVersion),
    "x-ide-version-code": normalizeTraeVersionCode(identity.buildVersion),
    "x-custom-trace-id": traceId,
    "x-flow-traceparent": `04-${traceId}-${traceId.slice(0, 16)}-01`,
    "request-traffic-type": "prod",
    "Content-Type": "application/json",
    "X-Cloudide-Token": credential.accessToken,
    // Omitted rather than sent empty: the desktop store does not always carry a
    // `userId` (an install that only recorded a username leaves it blank), and
    // an empty header claims an identity the request does not have.
    ...credential.userId === "" ? {} : { "x-uid": credential.userId },
    "x-request-id": requestId,
    "x-trae-request-id": requestId,
    "Accept": "text/event-stream"
  };
}
function prepareSoloBody(source, defaultModel = "glm-5.2", functionName, capability, maxMode = false) {
  const input = JSON.parse(source);
  const model = typeof input["model"] === "string" && input["model"].trim() !== "" ? input["model"].trim() : defaultModel;
  const wireEffort = typeof input["reasoning_effort"] === "string" ? traeWireEffort(input["reasoning_effort"], capability) : void 0;
  const body = {
    ...Array.isArray(input["messages"]) ? { messages: input["messages"] } : {},
    model,
    config_name: model,
    function: functionName ?? TRAE_SOLO_FUNCTION,
    stream: true,
    // SOLO has no tool_choice field; withholding tools enforces the caller's none.
    ...input["tool_choice"] !== "none" && Array.isArray(input["tools"]) ? { tools: input["tools"] } : {},
    ...wireEffort === void 0 ? {} : { reasoning_effort: wireEffort },
    // Max mode is a separate window the upstream only serves when the request
    // asks for it (`v2_max_mode_enabled`, the flag Trae's own client sends when
    // the Max switch is on). Declaring the larger window without sending it
    // would size the host's budget for room the gateway then refuses.
    ...maxMode ? { extra_info: { v2_max_mode_enabled: true } } : {}
  };
  if (Array.isArray(body["messages"])) {
    for (const raw of body["messages"]) {
      if (typeof raw !== "object" || raw === null) continue;
      const message = raw;
      if (message["role"] === "developer") message["role"] = "system";
      if (typeof message["content"] === "string") message["content"] = [{ type: "text", text: message["content"] }];
      if (message["role"] === "assistant" && Array.isArray(message["tool_calls"])) {
        for (const rawCall of message["tool_calls"]) {
          if (typeof rawCall !== "object" || rawCall === null) continue;
          const call = rawCall;
          if (typeof call["function"] === "object" && call["function"] !== null) {
            call["function_call"] = call["function"];
            delete call["function"];
          }
        }
      }
      if (message["role"] === "tool") {
        if (typeof message["tool_call_id"] !== "string" || message["tool_call_id"] === "") {
          throw new Error("Trae SOLO tool message requires tool_call_id");
        }
      }
    }
  }
  if (Array.isArray(body["tools"])) {
    for (const raw of body["tools"]) {
      if (typeof raw !== "object" || raw === null) continue;
      const fn = raw["function"];
      if (typeof fn !== "object" || fn === null) continue;
      const record = fn;
      if (typeof record["parameters"] === "object" && record["parameters"] !== null) record["parameters"] = JSON.stringify(record["parameters"]);
    }
  }
  return JSON.stringify(body);
}
function classifyTraeUpstreamError(status) {
  return (0, import_upstream_errors.classifyUpstreamHttpError)(status);
}
function finitePositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
const TRAE_MEMBER_PLANS = {
  1: "Pro",
  2: "Pro+",
  3: "Ultra",
  4: "Pro",
  5: "Lite",
  100: "Express"
};
function wireModelFeatures(raw) {
  if (typeof raw !== "string" || raw === "") return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const features = parsed;
  const result = {};
  const rate = features.consumption_rate?.data?.rate;
  if (features.consumption_rate?.enable === true && typeof rate === "number" && Number.isFinite(rate) && rate >= 0) {
    result.creditMultiplier = rate;
  }
  const identities = features.access?.data?.identity_list;
  if (Array.isArray(identities) && identities.length > 0 && !identities.includes(0)) {
    const plans = identities.filter((id) => typeof id === "number" && Object.hasOwn(TRAE_MEMBER_PLANS, id)).map((id) => TRAE_MEMBER_PLANS[id]);
    if (plans.length > 0) result.requiredPlans = [...new Set(plans)];
  }
  return result;
}
function variantReach(variant) {
  return Math.max(variant.contextWindow ?? variant.promptMaxTokens ?? 0, variant.maxContextWindow ?? 0);
}
function prefersVariant(candidate, current) {
  const candidateWindow = candidate.contextWindow ?? candidate.promptMaxTokens ?? 0;
  const currentWindow = current.contextWindow ?? current.promptMaxTokens ?? 0;
  if (candidateWindow !== currentWindow) return candidateWindow > currentWindow;
  const candidateMax = candidate.maxContextWindow ?? 0;
  const currentMax = current.maxContextWindow ?? 0;
  if (candidateMax !== currentMax) return candidateMax > currentMax;
  return (candidate.maxTokens ?? 0) > (current.maxTokens ?? 0);
}
function traeVariantFor(model, window) {
  const variants = model.variants ?? [];
  if (variants.length === 0) return void 0;
  const wanted = window !== void 0 && window > 0 ? window : model.contextWindow ?? 0;
  const own = variants.filter((variant) => (variant.contextWindow ?? 0) >= wanted);
  const reaching = own.length > 0 ? own : variants.filter((variant) => variantReach(variant) >= wanted);
  const exhausted = reaching.length === 0;
  const pool = exhausted ? variants : reaching;
  let best;
  for (const variant of pool) {
    if (best === void 0) {
      best = variant;
      continue;
    }
    const out = variant.maxTokens ?? 0;
    const bestOut = best.maxTokens ?? 0;
    if (exhausted) {
      const tier = variant.contextWindow ?? 0;
      const bestTier = best.contextWindow ?? 0;
      if (tier > bestTier) best = variant;
      else if (tier === bestTier && out > bestOut) best = variant;
      continue;
    }
    if (out > bestOut) best = variant;
    else if (out === bestOut && variantReach(variant) < variantReach(best)) best = variant;
  }
  return best;
}
function figuresFrom(variants) {
  const windows = variants.map((v) => v.contextWindow ?? 0);
  const defaultWindow = Math.max(0, ...windows);
  const declaredCeiling = Math.max(0, ...variants.map(variantReach));
  const ceiling = defaultWindow <= 0 ? declaredCeiling : declaredCeiling > defaultWindow ? declaredCeiling : TRAE_MAX_CONTEXT_WINDOW;
  const serving = traeVariantFor({ id: "", name: "", variants }, defaultWindow);
  return {
    contextWindow: defaultWindow > 0 ? defaultWindow : void 0,
    maxContextWindow: ceiling > defaultWindow ? ceiling : void 0,
    maxTokens: serving?.maxTokens,
    function: serving?.function
  };
}
function collectTraeVariants(list, directoryFunction, byId) {
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null) continue;
    const config = raw;
    const id = config["config_name"];
    const variants = typeof id === "string" ? byId.get(id.trim()) : void 0;
    if (!variants) continue;
    const details = Array.isArray(config["model_detail_list"]) ? config["model_detail_list"] : [];
    const detail = typeof details[0] === "object" && details[0] !== null ? details[0] : {};
    const contextTokens = typeof config["context_window_tokens"] === "object" && config["context_window_tokens"] !== null ? config["context_window_tokens"] : {};
    const variant = {
      function: directoryFunction,
      contextWindow: finitePositive(contextTokens["dev"]),
      maxContextWindow: finitePositive(contextTokens["max"]),
      promptMaxTokens: finitePositive(detail["prompt_max_tokens"]),
      maxTokens: finitePositive(detail["max_tokens"])
    };
    const previous = variants.get(directoryFunction);
    if (!previous || prefersVariant(variant, previous)) {
      variants.set(directoryFunction, variant);
    }
  }
}
function mergeTraeDirectory(previous, next, failedFunctions) {
  const failed = new Set(failedFunctions);
  const merged = new Map(next.map((model) => [model.id, model]));
  for (const model of previous) {
    const current = merged.get(model.id);
    if (current === void 0) continue;
    const retained = (model.variants ?? []).filter((variant) => failed.has(variant.function));
    if (retained.length === 0) continue;
    const variants = [
      ...(current.variants ?? []).filter((variant) => !retained.some((old) => old.function === variant.function)),
      ...retained
    ];
    merged.set(model.id, { ...current, ...figuresFrom(variants), variants });
  }
  return [...merged.values()];
}
const TRAE_CHECKIN_STATUS_PATH = "/trae/api/v2/ug/checkin_credits/status";
const TRAE_CHECKIN_CLAIM_PATH = "/trae/api/v2/ug/checkin_credits/claim";
const TRAE_HEADERS_TIMEOUT_MS = 6e4;
const TRAE_PAY_STATUS_PATH = "/trae/api/v1/pay/ide_user_pay_status";
const TRAE_CHECKIN_DEVICE_CLAIMED = 9095;
function traePayStatusOf(payload) {
  const record = payload !== null && typeof payload === "object" ? payload : {};
  const identity = typeof record["user_pay_identity"] === "number" && Number.isFinite(record["user_pay_identity"]) ? record["user_pay_identity"] : -1;
  const named = typeof record["user_pay_identity_str"] === "string" ? record["user_pay_identity_str"].trim() : "";
  const trial = record["trial_status"] !== null && typeof record["trial_status"] === "object" ? record["trial_status"] : {};
  return {
    plan: named !== "" ? named : identity === 0 ? "Free" : identity > 0 ? `Plan ${identity}` : "",
    inTrial: trial["is_in_trial"] === true
  };
}
const TRAE_USAGE_PATH = "/trae/api/v2/pay/web_user_ent_usage";
function traeCreditLimitOf(record) {
  const base = record["entitlement_base_info"];
  if (base === null || typeof base !== "object" || Array.isArray(base)) return void 0;
  const info = base;
  const quota = info["quota"];
  const limit = quota !== null && typeof quota === "object" && !Array.isArray(quota) ? traeNumber(quota["credits_limit"], NaN) : NaN;
  return Number.isFinite(limit) && limit > 0 ? limit : void 0;
}
function traePackNameOf(pack, base) {
  const group = typeof pack["group_name"] === "string" ? pack["group_name"].trim() : "";
  if (group !== "") return group;
  const extra = base["product_extra"];
  const named = extra !== null && typeof extra === "object" && !Array.isArray(extra) ? extra["package_extra"] : void 0;
  const packageName = named !== null && typeof named === "object" && !Array.isArray(named) ? named["package_name"] : void 0;
  if (typeof packageName === "string" && packageName.trim() !== "") return packageName.trim();
  const described = typeof pack["display_desc"] === "string" ? pack["display_desc"].trim() : "";
  return described === "" ? "credits" : described;
}
function traeCreditPacksOf(payload) {
  const envelope = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const list = envelope["user_entitlement_pack_list"];
  if (!Array.isArray(list)) return [];
  const packs = [];
  const now = Date.now();
  for (const entry of list) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const pack = entry;
    if (pack["is_hide"] === true) continue;
    const total = traeCreditLimitOf(pack);
    if (total === void 0) continue;
    const usage = pack["usage"];
    const consumed = usage !== null && typeof usage === "object" && !Array.isArray(usage) ? traeNumber(usage["credits_amount"], 0) : 0;
    const remaining = Math.max(0, total - consumed);
    if (remaining <= 0) continue;
    const base = pack["entitlement_base_info"];
    const expiresAt = (0, import_source_login.sourceExpiryMs)(pack["expire_time"]);
    if (expiresAt > 0 && expiresAt <= now) continue;
    packs.push({
      name: traePackNameOf(pack, base),
      remaining,
      total,
      ...expiresAt > 0 ? { expiresAtMs: expiresAt } : {}
    });
  }
  return packs;
}
function traeUsageSummaryOf(payload) {
  const envelope = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const summary = envelope["usage_summary"];
  const record = summary !== null && typeof summary === "object" && !Array.isArray(summary) ? summary : {};
  const total = traeNumber(record["total_amount"], NaN);
  const consumed = traeNumber(record["consumed_amount"], NaN);
  if (!Number.isFinite(total) || !Number.isFinite(consumed)) {
    throw new Error("Trae usage answer has no usable totals");
  }
  return {
    remainingAmount: Math.max(0, total - consumed),
    packs: traeCreditPacksOf(payload)
  };
}
function traeNumber(value, fallback) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) ? n : fallback;
}
function traeFlag(value) {
  return value === true || value === "true";
}
function traeEnabled(value) {
  if (value === false || value === 0) return false;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    return text !== "false" && text !== "0";
  }
  return true;
}
function traeCheckinStatusOf(payload) {
  const record = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  return {
    enable: traeEnabled(record["enable"]),
    checkedIn: traeFlag(record["checked_in"]),
    didCheckedIn: traeFlag(record["did_checked_in"]),
    credits: traeNumber(record["credits"], 0),
    code: traeNumber(record["code"], -1),
    ...typeof record["message"] === "string" ? { message: record["message"] } : {}
  };
}
class TraeSoloUpstreamClient {
  constructor(options) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }
  fetchImpl;
  /** Read the current roster and enrich it with callable variants and capacity. */
  async fetchModels(signal) {
    const [credential, identity] = await Promise.all([this.options.credential(), this.options.identity()]);
    const region = (0, import_trae_discovery.traeRegionOfCredential)(credential);
    const directory = await this.readRemoteModels(credential, region, signal);
    const base = REGION_GATEWAYS[region].chat;
    const headers = { ...buildTraeHeaders(credential, identity), Accept: "application/json" };
    const byId = new Map(directory.map(({ id }) => [id, /* @__PURE__ */ new Map()]));
    const failedFunctions = [];
    const answers = await Promise.all(TRAE_DIRECTORY_FUNCTIONS[region].map(async (directoryFunction) => {
      const transport = new AbortController();
      try {
        const response = await this.fetchImpl(traeEndpoint(base, TRAE_SOLO_MODELS_PATH), {
          redirect: "error",
          method: "POST",
          headers,
          body: JSON.stringify({
            function: directoryFunction,
            config_names: null,
            need_prompt: false,
            current_config_info: null,
            poly_prompt: true,
            mode_type: null,
            agent_type: null
          }),
          signal: AbortSignal.any([transport.signal, signal ?? AbortSignal.timeout(3e4)])
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const document = await response.json();
        if (!Array.isArray(document["config_info_list"])) {
          throw new Error("no config_info_list");
        }
        return { directoryFunction, list: document["config_info_list"] };
      } catch {
        return { directoryFunction, list: void 0 };
      } finally {
        transport.abort();
      }
    }));
    for (const answer of answers) {
      if (answer.list === void 0) {
        failedFunctions.push(answer.directoryFunction);
        continue;
      }
      collectTraeVariants(answer.list, answer.directoryFunction, byId);
    }
    for (const model of directory) {
      const variants = byId.get(model.id);
      if (!variants || variants.has(TRAE_MODEL_FUNCTION)) continue;
      const base2 = model.variants?.find((variant) => variant.function === TRAE_MODEL_FUNCTION);
      if (base2 !== void 0) variants.set(TRAE_MODEL_FUNCTION, { ...base2 });
    }
    signal?.throwIfAborted();
    const models = directory.map((model) => {
      const detail = byId.get(model.id);
      if (!detail?.size) return model;
      const variants = Array.from(detail.values(), ({ promptMaxTokens, ...variant }) => {
        const remote = variant.function === TRAE_MODEL_FUNCTION ? model : void 0;
        variant.contextWindow ??= remote?.contextWindow ?? promptMaxTokens;
        variant.maxContextWindow ??= remote?.maxContextWindow;
        return variant;
      });
      return { ...model, ...figuresFrom(variants), variants };
    });
    return { models, partial: failedFunctions.length > 0, failedFunctions };
  }
  async readRemoteModels(credential, region, signal) {
    const dressing = region === "ai" ? { referer: "https://coresg-normal.trae.ai/", timezone: "Asia/Singapore", language: "en" } : { referer: "https://solo.trae.cn/", timezone: "Asia/Shanghai", language: "zh-cn" };
    const transport = new AbortController();
    try {
      const response = await this.fetchImpl(
        `${REGION_GATEWAYS[region].remote}/models?functions=${TRAE_MODEL_FUNCTION}`,
        {
          redirect: "error",
          headers: {
            "Authorization": `Cloud-IDE-JWT ${credential.accessToken}`,
            "Content-Type": "application/json",
            "x-trae-client-type": "web",
            "x-trae-user-timezone": dressing.timezone,
            "x-preferenced-language": dressing.language,
            "Referer": dressing.referer
          },
          signal: AbortSignal.any([transport.signal, signal ?? AbortSignal.timeout(3e4)])
        }
      );
      if (!response.ok) throw new Error(`Trae model directory failed: HTTP ${response.status}`);
      const json = await response.json();
      const models = collectTraeRemoteModels(Array.isArray(json.data?.list) ? json.data.list : []);
      if (models.length === 0) throw new Error("Trae model directory contained no models");
      return models;
    } finally {
      transport.abort();
    }
  }
  /** Today's check-in state for this credential (CN only). */
  async fetchCheckinStatus(signal, deviceId) {
    return this.postCheckin(TRAE_CHECKIN_STATUS_PATH, signal, deviceId);
  }
  async fetchUsageSummary(signal) {
    const payload = await this.postPayJson(TRAE_USAGE_PATH, "Trae usage", {
      region: "cn",
      body: { require_usage: true },
      signal
    });
    return traeUsageSummaryOf(payload);
  }
  async fetchPayStatus(signal) {
    const payload = await this.postPayJson(TRAE_PAY_STATUS_PATH, "Trae pay status", { region: "ai", signal });
    return traePayStatusOf(payload);
  }
  /** Read the status again after claiming to get the amount. */
  async claimCheckin(signal, deviceId) {
    return this.postCheckin(TRAE_CHECKIN_CLAIM_PATH, signal, deviceId);
  }
  async postCheckin(path, signal, deviceId) {
    const payload = await this.postPayJson(path, "Trae check-in", { region: "cn", signal, deviceId });
    return traeCheckinStatusOf(payload);
  }
  async postPayJson(path, label, options) {
    const { region, body = {}, signal, deviceId } = options;
    const credential = await this.options.credential();
    if ((0, import_trae_discovery.traeRegionOfCredential)(credential) !== region) {
      throw new Error(`${label} exists on ${region === "cn" ? "CN" : "the international region"} only`);
    }
    const response = await this.fetchImpl(traeEndpoint(REGION_GATEWAYS[region].pay, path), {
      redirect: "error",
      method: "POST",
      headers: {
        "Authorization": `Cloud-IDE-JWT ${credential.accessToken}`,
        "X-User-Region": region,
        "x-device-id": deviceId ?? (await this.options.identity()).deviceId,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(3e4)
    });
    const limit = 200;
    if (!response.ok) {
      const detail = await (0, import_upstream.readErrorBody)(response, limit, signal);
      throw new Error(`${label} failed: HTTP ${response.status} ${detail}`.trimEnd());
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${label}: response is not valid JSON \u2014 ${text.slice(0, limit) || "(empty)"}`);
    }
  }
  /** Send one chat body through the credential's regional gateway. */
  async chatStream(bodyJson, signal, functionName, capability, timeouts, maxMode) {
    let prepared;
    try {
      prepared = prepareSoloBody(bodyJson, void 0, functionName, capability, maxMode === true);
    } catch (error) {
      const message = error instanceof Error && error.message !== "" ? error.message : "invalid JSON request";
      return { ok: false, status: 400, kind: "client", message };
    }
    let credential;
    let identity;
    try {
      [credential, identity] = await Promise.all([this.options.credential(), this.options.identity()]);
    } catch (error) {
      return { ok: false, status: 503, kind: "server", message: `identity read failed: ${String(error instanceof Error ? error.message : error)}` };
    }
    const headers = buildTraeHeaders(credential, identity);
    const base = REGION_GATEWAYS[(0, import_trae_discovery.traeRegionOfCredential)(credential)].chat;
    let response;
    const deadline = (0, import_upstream.headersDeadline)(signal, timeouts?.headersMs ?? TRAE_HEADERS_TIMEOUT_MS);
    try {
      response = await this.fetchImpl(traeEndpoint(base, TRAE_SOLO_CHAT_PATH), {
        redirect: "error",
        method: "POST",
        headers,
        body: prepared,
        signal: deadline.signal
      });
    } catch (error) {
      if (signal?.aborted === true) {
        return { ok: false, status: 0, kind: "aborted", message: "cancelled by the caller" };
      }
      return { ok: false, status: 0, kind: "server", message: `transport error: ${String(error)}` };
    } finally {
      deadline.arrived();
    }
    if (response.ok) {
      return {
        ok: true,
        response: response.body === null ? response : new Response((0, import_upstream.withIdleWatchdog)(response.body, timeouts?.idleMs, signal, deadline.abort), {
          status: response.status,
          headers: response.headers
        })
      };
    }
    const text = await (0, import_upstream.readErrorBody)(response, 1024, signal);
    deadline.abort();
    return {
      ok: false,
      status: response.status,
      kind: classifyTraeUpstreamError(response.status),
      message: text || `Trae SOLO returned HTTP ${response.status}`,
      // The rate limit's own wait time, carried out so the gateway can answer
      // with it: the in-stream path already relays one, and a client told to
      // wait retries at once without it.
      retryAfter: response.headers.get("retry-after")
    };
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  TRAE_CHECKIN_CLAIM_PATH,
  TRAE_CHECKIN_DEVICE_CLAIMED,
  TRAE_CHECKIN_STATUS_PATH,
  TRAE_PAY_STATUS_PATH,
  TRAE_USAGE_PATH,
  TraeSoloUpstreamClient,
  classifyTraeUpstreamError,
  mergeTraeDirectory,
  prepareSoloBody,
  traeVariantFor
});
