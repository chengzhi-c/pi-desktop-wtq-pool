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
var shim_exports = {};
__export(shim_exports, {
  createWorkBuddyShim: () => createWorkBuddyShim,
  unavailableAnswer: () => unavailableAnswer
});
module.exports = __toCommonJS(shim_exports);
var import_accounts = require("./accounts");
var import_upstream = require("./upstream");
var import_trae_sse = require("./trae-sse");
var import_loopback = require("./loopback");
var import_log = require("./log");
function completionFrame(data) {
  try {
    return JSON.parse(data) ?? void 0;
  } catch {
    return void 0;
  }
}
function eventWithData(raw, data, finishTail) {
  const separator = /\r\n|\r|\n/.exec(raw)?.[0] ?? "\n";
  const replacement = data.split("\n").map((line) => "data: " + line).join(separator);
  const lines = raw.split(/\r\n|\r|\n/);
  const output = [];
  let replaced = false;
  for (const line of lines) {
    if (line === "data" || line.startsWith("data:")) {
      if (!replaced) output.push(replacement);
      replaced = true;
    } else {
      output.push(line);
    }
  }
  let frame = replaced ? output.join(separator) : replacement;
  if (finishTail && !/(?:\r\n|\r|\n){2}$/u.test(frame)) frame += separator + separator;
  return Buffer.from(frame);
}
const KIND_STATUS = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  waf_block: 502,
  not_found: 404,
  server: 502,
  client: 400,
  model_tier: 400,
  account_restricted: 403,
  transport: 502,
  aborted: 499
};
const MODEL_TIER_HOLD_MS = 24 * 60 * 60 * 1e3;
const MAX_TRANSPORT_ATTEMPTS = 2;
const emptyStreamAttemptsFor = (poolSize) => Math.max(3, poolSize);
function classifyEnvelopeCode(code, text) {
  if (code === "6004") return "soft_rate";
  if (code === "11158") return "model_tier";
  if (code === "11140") return "account_restricted";
  if (code === "12153") return "session_dead";
  if ((0, import_upstream.isHardCreditText)(text)) return "hard_credit";
  const kind = (0, import_upstream.classifyUpstreamError)(200, text);
  return kind === "client" ? void 0 : kind;
}
function upstreamHostOf(account) {
  return (0, import_upstream.chatHostOf)(account.credential);
}
const EMPTY_STREAM_REFUSAL = "workbuddy returned an empty answer stream";
async function peekAnswerHead(reader) {
  const head = [];
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let ended = false;
  let jsonLooking = false;
  for (; ; ) {
    const next = await reader.read();
    if (next.done) {
      ended = true;
      break;
    }
    head.push(next.value);
    bytes += next.value.byteLength;
    text += decoder.decode(next.value, { stream: true });
    const trimmed2 = text.replace(/^\uFEFF/, "").trimStart();
    if (trimmed2 === "") {
      if (bytes >= import_loopback.PEEK_MAX_BYTES || head.length >= import_loopback.PEEK_MAX_CHUNKS) break;
      continue;
    }
    jsonLooking = trimmed2.startsWith("{") || trimmed2.startsWith("[");
    if (!jsonLooking) break;
    if (ended || bytes >= import_loopback.PEEK_MAX_BYTES / 8 || head.length >= import_loopback.PEEK_MAX_CHUNKS) break;
  }
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed === "" && ended) {
    return { head, ended, refusal: EMPTY_STREAM_REFUSAL };
  }
  if (!jsonLooking) return { head, ended };
  try {
    const parsed = JSON.parse(trimmed);
    const code = parsed["code"] ?? parsed["errCode"] ?? parsed["errorCode"];
    const msg = parsed["msg"] ?? parsed["message"] ?? parsed["error"];
    const detail = typeof msg === "string" && msg.trim() !== "" ? msg.trim() : "";
    const named = code === void 0 || code === null || code === 0 || code === "0" ? "" : `code ${String(code)}`;
    const sentence = [named, detail].filter((part) => part !== "").join(" \xB7 ");
    return {
      head,
      ended,
      // The raw envelope is kept for the reset-time reader: `refusal` is a
      // rewritten sentence, so a structured `resetAt` field would be lost before
      // the rate-limit branch could see it.
      body: trimmed,
      refusal: sentence === "" ? "workbuddy answered 200 with a JSON body where a stream was expected" : `workbuddy answered 200 with ${sentence}`,
      ...named === "" ? {} : { code: String(code) }
    };
  } catch {
    return {
      head,
      ended,
      body: trimmed,
      refusal: `workbuddy answered 200 with a body that is neither a stream nor an envelope: ${(0, import_loopback.safeMessage)(trimmed.slice(0, 200))}`
    };
  }
}
function declaredEffortOf(catalog, modelId) {
  const model = rosterFor(catalog).find((entry) => entry.id === modelId);
  const effort = model?.defaultThinkingLevel;
  if (effort === void 0 || effort === "") return void 0;
  const supported = model?.supportedEfforts;
  if (supported !== void 0 && supported.length > 0 && !supported.includes(effort)) return void 0;
  return effort;
}
function rosterFor(catalog) {
  const visible = catalog.visible();
  if (visible.length > 0) return visible;
  return catalog.current();
}
function withReasoningEffort(prepared, effort) {
  let body;
  try {
    body = JSON.parse(prepared);
  } catch {
    return void 0;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return void 0;
  const request = body;
  const named = request["reasoning_effort"];
  if (typeof named === "string" && named !== "") return void 0;
  request["reasoning_effort"] = effort;
  return JSON.stringify(request);
}
const PARAMETER_REJECTION = /"code"\s*:\s*"?11133\b/;
function isContextTooLong(body) {
  if (body.includes("context_length_exceeded")) return true;
  if (body.includes("input length too long")) return true;
  if (body.includes('"code":11115')) return true;
  if (/exceeds?\s+(the\s+)?(model\s+)?context\s+(window|limit)/iu.test(body)) return true;
  return false;
}
const holdUntil = () => Date.now() + import_accounts.POOL_HOLD_MS;
function resetFromRetryAfter(seconds) {
  if (seconds === void 0) return void 0;
  return Date.now() + seconds * 1e3;
}
function unavailableAnswer(pool, live, now, modelId, failures) {
  const cause = failures?.size === 1 ? failures.keys().next().value : void 0;
  const reasons = live.map((account) => pool.unavailableReason(account.id, now, modelId));
  const only = new Set(reasons).size === 1 ? reasons[0] : void 0;
  const limited = live.filter((_, index) => reasons[index] === "rate-limited");
  const retryAfterSeconds2 = limited.length === 0 ? void 0 : (0, import_loopback.boundedRetryAfterSeconds)(Math.ceil((Math.min(...limited.map((account) => Math.max(
    account.cooldownUntilMs,
    account.modelCooldowns[modelId] ?? 0
  ))) - now) / 1e3));
  if (only === "rate-limited") {
    return { status: 429, code: "soft_rate", detail: `every account is rate-limited for model ${modelId}`, retryAfterSeconds: retryAfterSeconds2 };
  }
  if (only === "plan") {
    return {
      status: 400,
      code: "model_tier",
      detail: `no WorkBuddy account has model ${modelId} in its plan; pick another model, or add an account whose plan includes it`
    };
  }
  if (only === null && cause === "transport") {
    return {
      status: KIND_STATUS.transport,
      code: "transport",
      detail: `WorkBuddy could not deliver a response for model ${modelId}; retry the request. ${failures?.get(cause)}`
    };
  }
  if (only === "server") {
    if (cause === "waf_block") {
      return {
        status: KIND_STATUS.waf_block,
        code: "waf_block",
        detail: "the upstream gateway (WAF) blocked the request; wait for the block to clear, or change network"
      };
    }
    return {
      status: cause === "server" ? KIND_STATUS.server : 503,
      code: "server",
      detail: `every WorkBuddy account is cooling after upstream server errors for model ${modelId}; retry shortly`
    };
  }
  if (only === "on hold" && cause === "hard_credit") {
    return {
      status: KIND_STATUS.hard_credit,
      code: "hard_credit",
      detail: `every WorkBuddy account is out of credits for model ${modelId}; top up the account, or add another account`
    };
  }
  if (only === "restricted by the upstream") {
    return {
      status: 403,
      code: "account_restricted",
      detail: "every WorkBuddy account was restricted by the upstream; appeal the restriction in the WorkBuddy console, or add another account"
    };
  }
  const detail = only === "sign-in expired" ? "every WorkBuddy sign-in for this gateway has expired; sign in again in the desktop app" : only === "sign-in refused" ? "every WorkBuddy sign-in was refused by the upstream; sign in again in the desktop app" : only === "on hold" ? `every WorkBuddy account is out of credits or otherwise on hold for model ${modelId}` : only === "under its credit reserve" ? "no account is available within its configured credit reserve" : `no WorkBuddy account is available for model ${modelId}`;
  if (only === "sign-in refused" && cause === "session_dead") {
    return { status: KIND_STATUS.session_dead, code: "session_dead", detail };
  }
  return { status: 503, code: "accounts_unavailable", detail, retryAfterSeconds: retryAfterSeconds2 };
}
function createWorkBuddyShim(options) {
  const { pool, client, catalog } = options;
  const region = options.region;
  const logger = options.logger;
  const server = (0, import_loopback.createLoopbackServer)({ port: options.port, label: "workbuddy shim", handle, logger });
  const ready = server.ready;
  function servedModels() {
    return (0, import_loopback.listedModels)(rosterFor(catalog), options.listedIds?.() ?? []);
  }
  async function handle(req, res) {
    if (!(0, import_loopback.guardsPass)(req, res)) return;
    const url = (0, import_loopback.requestPathname)(req.url);
    if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
      (0, import_loopback.writeJson)(res, 200, { ok: true, pool: pool.status() });
      return;
    }
    if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
      (0, import_loopback.writeJson)(res, 200, {
        object: "list",
        data: servedModels().map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: "workbuddy"
        }))
      });
      return;
    }
    if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
      await chatCompletions(req, res);
      return;
    }
    (0, import_loopback.writeOpenAIError)(res, 404, "not_found", `no such route: ${req.method} ${url}`);
  }
  async function chatCompletions(req, res) {
    if (!(0, import_loopback.isJsonContentType)(req)) {
      (0, import_loopback.writeOpenAIError)(res, 415, "unsupported_media_type", "Content-Type must be application/json");
      return;
    }
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const raw = (await (0, import_loopback.readRequestBody)(req)).toString("utf8");
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "body is not valid JSON");
      return;
    }
    const modelId = typeof body?.model === "string" ? body.model.trim() : "";
    if (modelId === "") {
      (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "model is required");
      return;
    }
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "messages must be a non-empty array");
      return;
    }
    if (!servedModels().some((model) => model.id === modelId) && catalog.hasLiveRoster()) {
      (0, import_loopback.writeOpenAIError)(res, 404, "not_found", `model not in the WorkBuddy directory: ${modelId}`);
      return;
    }
    let prepared = client.prepareChatBody(body.model === modelId ? raw : JSON.stringify({ ...body, model: modelId }));
    const skipped = /* @__PURE__ */ new Set();
    const failures = /* @__PURE__ */ new Map();
    let tried = 0;
    let transportAttempts = 0;
    const transportHosts = /* @__PURE__ */ new Set();
    const hasUntriedHost = () => {
      for (const peer of pool.available(Date.now(), modelId, region)) {
        if (!skipped.has(peer.id) && !transportHosts.has(upstreamHostOf(peer))) return true;
      }
      return false;
    };
    const skipHost = (host) => {
      for (const peer of pool.list(region)) {
        if (upstreamHostOf(peer) === host) skipped.add(peer.id);
      }
    };
    const transportSpent = (host) => {
      transportHosts.add(host);
      transportAttempts += 1;
      if (transportAttempts < MAX_TRANSPORT_ATTEMPTS) return false;
      if (!hasUntriedHost()) return true;
      skipHost(host);
      return false;
    };
    let emptyStreams = 0;
    const refreshedSessions = /* @__PURE__ */ new Set();
    let retryAccountId;
    const eligibleAccount = (id) => pool.available(Date.now(), modelId, region).find((candidate) => candidate.id === id);
    if (controller.signal.aborted) return;
    const firstAccount = await pool.acquire(modelId, region, skipped);
    const poolSize = pool.list(region).length;
    const maxAttempts = Math.max(8, poolSize * 2 + 2);
    const maxEmptyStreams = emptyStreamAttemptsFor(poolSize);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (controller.signal.aborted) return;
      const accountId = attempt === 0 ? firstAccount?.id : retryAccountId ?? (await pool.acquire(modelId, region, skipped))?.id;
      retryAccountId = void 0;
      if (controller.signal.aborted) return;
      if (accountId === void 0) break;
      const account = eligibleAccount(accountId);
      if (account === void 0) continue;
      tried += 1;
      const credential = account.credential;
      let result = await client.chatStream(credential, prepared, controller.signal);
      if (result.ok) {
        const reader = (0, import_loopback.relayStreamOf)(result.response).getReader();
        if (controller.signal.aborted) {
          (0, import_loopback.cancelReader)(reader);
          return;
        }
        const cancel = () => {
          void reader.cancel().catch(() => {
          });
        };
        res.once("close", cancel);
        let sawFinish = false;
        let expectsTool = false;
        let sawOutput = false;
        let unreadableFrame = false;
        const toolArguments = new import_loopback.ToolArgumentProgress();
        const toolChoices = /* @__PURE__ */ new Set();
        const pendingTools = [];
        let envelopeFailure;
        const headers = result.response.headers;
        let headFailure;
        let headIsEmptyStream = false;
        const decoder = new TextDecoder();
        const frames = [];
        const sse = new import_trae_sse.SseDecoder((raw2, event) => frames.push({ raw: raw2, event }));
        const finishChunk = (reason) => Buffer.from(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: reason }]
        })}

`);
        const finishTurn = async (completed, chunk) => {
          if (sawFinish && !unreadableFrame) return;
          const reason = (0, import_loopback.truncatedStreamReason)({
            output: sawOutput,
            completed,
            unreadableFrame,
            openToolArguments: toolArguments.incomplete(expectsTool)
          });
          if (reason !== void 0) throw new Error(reason);
          for (const tool of pendingTools) await (0, import_loopback.writeChunk)(res, tool);
          pendingTools.length = 0;
          await (0, import_loopback.writeChunk)(res, chunk ?? finishChunk((0, import_loopback.openAIFinishReason)(void 0, toolChoices.size > 0)));
          sawFinish = true;
        };
        const startStream = () => {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no"
          });
          res.flushHeaders();
        };
        const failInBand = (chunk) => {
          if (controller.signal.aborted || !res.writable) return;
          res.write(chunk);
          if (!sawFinish) res.write(finishChunk("stop"));
          res.end("data: [DONE]\n\n");
        };
        const relayFrames = async (finishTail = false) => {
          for (const { raw: raw2, event } of frames.splice(0)) {
            const chunk = Buffer.from(finishTail ? raw2 + "\n\n" : raw2);
            if (event === void 0) {
              await (0, import_loopback.writeChunk)(res, chunk);
              continue;
            }
            if (event.data === "[DONE]") {
              await finishTurn(true);
              res.end(chunk);
              return true;
            }
            if (event.event !== "error" && event.data.trim() === "") continue;
            const frame = completionFrame(event.data);
            if (frame === void 0) {
              unreadableFrame = true;
              await finishTurn(false);
              return true;
            }
            if (event.event === "error" || frame.error != null) {
              const data = frame.choices ? JSON.stringify({ ...frame, choices: [] }) : event.data;
              failInBand(eventWithData(raw2, (0, import_loopback.redactSecrets)(data), finishTail));
              return true;
            }
            if (!Array.isArray(frame.choices) || frame.choices.length === 0) {
              await (0, import_loopback.writeChunk)(res, chunk);
              continue;
            }
            if (sawFinish) continue;
            let hasTools = false;
            let finished = false;
            let changed = false;
            for (const [position, choice] of frame.choices.entries()) {
              const index = typeof choice?.index === "number" && Number.isInteger(choice.index) ? choice.index : position;
              const delta = choice?.delta;
              if (typeof delta?.content === "string" && delta.content !== "") sawOutput = true;
              if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length === 0) {
                delete delta.tool_calls;
                changed = true;
              }
              if (toolArguments.add(delta?.tool_calls)) {
                hasTools = true;
                sawOutput = true;
                toolChoices.add(index);
              }
              const finish = choice?.finish_reason;
              if (typeof finish !== "string" || finish === "" || finish === "null") continue;
              finished = true;
              if (finish === "tool_calls") expectsTool = true;
              if (finish === "stop" && toolChoices.has(index)) {
                choice.finish_reason = "tool_calls";
                changed = true;
              }
            }
            if (hasTools || finished && (expectsTool || pendingTools.length > 0)) {
              const visible = [];
              for (const [position, choice] of frame.choices.entries()) {
                if (!choice?.delta) continue;
                const { tool_calls, ...delta } = choice.delta;
                if (Object.keys(delta).length === 0) continue;
                visible.push({ index: choice.index ?? position, delta, finish_reason: null });
                choice.delta = tool_calls == null ? {} : { tool_calls };
              }
              if (visible.length > 0) {
                const content = { ...frame, choices: visible, usage: void 0 };
                await (0, import_loopback.writeChunk)(res, eventWithData(raw2, JSON.stringify(content), finishTail));
                changed = true;
              }
            }
            const outgoing = changed ? eventWithData(raw2, JSON.stringify(frame), finishTail) : chunk;
            if (finished) await finishTurn(true, outgoing);
            else if (hasTools) pendingTools.push(outgoing);
            else await (0, import_loopback.writeChunk)(res, outgoing);
          }
          return false;
        };
        const relayLoop = async () => {
          let head = [];
          let ended = false;
          try {
            const peeked = await peekAnswerHead(reader);
            if (controller.signal.aborted) return;
            head = peeked.head;
            ended = peeked.ended;
            if (peeked.refusal !== void 0) {
              if (peeked.ended && peeked.refusal === EMPTY_STREAM_REFUSAL) {
                headFailure = peeked.refusal;
                headIsEmptyStream = true;
                logger?.warn?.(`${import_log.LOG_PREFIX}: ${(0, import_log.accountLogTag)(account.label)} answered 200 with an empty stream; rotating`);
                return;
              }
              logger?.warn?.(`${import_log.LOG_PREFIX}: ${(0, import_log.accountLogTag)(account.label)} answered 200 with no stream`);
              if (peeked.code === "11128" || (0, import_loopback.unapprovedChannelRefusal)(peeked.refusal) !== void 0) {
                (0, import_loopback.writeOpenAIError)(res, 400, "upstream_channel_check", (0, import_loopback.channelCheckRefusal)());
                return;
              }
              const envelopeKind = classifyEnvelopeCode(peeked.code, peeked.refusal);
              if (envelopeKind === "soft_rate" || envelopeKind === "hard_credit" || envelopeKind === "session_dead" || envelopeKind === "account_restricted" || envelopeKind === "model_tier") {
                envelopeFailure = {
                  ok: false,
                  status: 200,
                  kind: envelopeKind,
                  message: peeked.body ?? peeked.refusal,
                  retryAfter: (0, import_upstream.retryAfterSeconds)(headers)
                };
                return;
              }
              (0, import_loopback.writeOpenAIError)(res, 502, "upstream_error", peeked.refusal);
              return;
            }
          } catch (error) {
            headFailure = (0, import_loopback.safeMessage)(error);
            logger?.warn?.(`${import_log.LOG_PREFIX}: ${(0, import_log.accountLogTag)(account.label)} failed before its first byte; rotating`);
            return;
          }
          logger?.info?.(`${import_log.LOG_PREFIX}: served by ${(0, import_log.accountLogTag)(account.label)}`);
          startStream();
          let headIndex = 0;
          try {
            for (; ; ) {
              const replayed = headIndex < head.length ? head[headIndex++] : void 0;
              const { done, value } = replayed !== void 0 ? { done: false, value: replayed } : ended ? { done: true, value: void 0 } : await reader.read();
              if (done || value === void 0) break;
              if (!res.writable) return;
              sse.push(decoder.decode(value, { stream: true }));
              if (await relayFrames()) return;
            }
            const rest = decoder.decode();
            if (rest !== "") sse.push(rest);
            sse.finish();
            if (await relayFrames(true)) return;
            if (controller.signal.aborted) return;
            await finishTurn(false);
            res.end("data: [DONE]\n\n");
          } catch (error) {
            if (controller.signal.aborted) return;
            logger?.warn?.(import_log.LOG_PREFIX + ": upstream stream failed mid-flight", error instanceof Error ? error.name : "unknown error");
            failInBand(Buffer.from(`data: ${JSON.stringify({
              error: { message: (0, import_loopback.safeMessage)(error), type: "upstream_error" }
            })}

`));
          }
        };
        try {
          await relayLoop();
        } finally {
          res.off("close", cancel);
          (0, import_loopback.cancelReader)(reader);
        }
        if (headFailure !== void 0) {
          failures.set("transport", headFailure.slice(0, 200));
          skipped.add(account.id);
          let spent;
          if (headIsEmptyStream) {
            emptyStreams += 1;
            spent = emptyStreams >= maxEmptyStreams;
          } else {
            spent = transportSpent(upstreamHostOf(account));
          }
          if (spent) break;
          continue;
        }
        if (envelopeFailure === void 0) return;
        result = envelopeFailure;
      }
      if (result.kind === "session_dead") {
        const current = eligibleAccount(accountId);
        if (current === void 0) continue;
        const needsRefresh = current.credential.accessToken === credential.accessToken && !refreshedSessions.has(accountId);
        const outcome = needsRefresh ? await pool.refreshAccountOutcome(accountId) : void 0;
        const latest = needsRefresh ? eligibleAccount(accountId) : current;
        if (latest === void 0) continue;
        if (outcome === "refreshed" || latest.credential.accessToken !== credential.accessToken) {
          refreshedSessions.add(accountId);
          retryAccountId = accountId;
          continue;
        }
        if (outcome === "failed") {
          logger?.warn?.(`${import_log.LOG_PREFIX}: ${(0, import_log.accountLogTag)(account.label)} could not refresh its sign-in; trying the next account without holding it`);
          skipped.add(accountId);
          failures.set("transport", "could not refresh the sign-in");
          continue;
        }
      }
      if (result.kind === "client" && PARAMETER_REJECTION.test(result.message) && !controller.signal.aborted) {
        const effort = declaredEffortOf(catalog, modelId);
        const fallback = effort === void 0 ? void 0 : withReasoningEffort(prepared, effort);
        if (fallback !== void 0) {
          logger?.info?.(`${import_log.LOG_PREFIX}: ${modelId} refused a request that named no effort; retrying with the model's declared default`);
          prepared = fallback;
          retryAccountId = accountId;
          continue;
        }
      }
      if (result.kind === "client" || result.kind === "not_found" || result.kind === "aborted") {
        if (isContextTooLong(result.message)) {
          (0, import_loopback.writeOpenAIError)(
            res,
            400,
            "context_length_exceeded",
            `the conversation exceeds ${modelId}'s context window. Shorten the conversation, start a new chat, or pick a model with a larger window (e.g. hy4-preview).`
          );
          return;
        }
        const unapproved = (0, import_loopback.unapprovedChannelRefusal)(result.message);
        if (unapproved !== void 0) {
          (0, import_loopback.writeOpenAIError)(res, 400, "upstream_channel_check", unapproved);
          return;
        }
        (0, import_loopback.writeOpenAIError)(
          res,
          KIND_STATUS[result.kind],
          result.kind,
          `workbuddy upstream ${result.kind} (http ${result.status}); attempts: ${tried}; ${result.message.slice(0, 400)}`
        );
        return;
      }
      failures.set(result.kind, result.message.slice(0, 200));
      if (result.kind === "transport") {
        skipped.add(account.id);
        if (transportSpent(upstreamHostOf(account))) break;
        logger?.warn?.(`${import_log.LOG_PREFIX}: ${(0, import_log.accountLogTag)(account.label)} transport failure; rotating`);
        continue;
      }
      if (result.kind === "soft_rate") {
        const bodyReset = (0, import_upstream.parseRateLimitReset)(result.message);
        const headerReset = resetFromRetryAfter(result.retryAfter);
        const resetAtMs = bodyReset !== void 0 && bodyReset > Date.now() ? headerReset === void 0 ? bodyReset : Math.max(bodyReset, headerReset) : headerReset;
        pool.penalize(account.id, resetAtMs, modelId);
      } else if (result.kind === "model_tier") {
        pool.blockModel(account.id, modelId, Date.now() + MODEL_TIER_HOLD_MS);
      } else if (result.kind === "account_restricted") {
        pool.penalize(account.id, holdUntil(), void 0, "restricted");
      } else if (result.kind === "hard_credit" || result.kind === "session_dead") {
        pool.penalize(
          account.id,
          holdUntil(),
          void 0,
          result.kind === "hard_credit" ? "spent" : "session"
        );
      } else {
        pool.penalize(account.id, void 0, void 0, false, "server");
      }
      logger?.warn(
        `${import_log.LOG_PREFIX}: ${(0, import_log.accountLogTag)(account.label)} ${result.kind} on ${modelId} (attempt ${attempt + 1}/${maxAttempts}); rotating`
      );
    }
    const accounts = pool.list(region);
    if (accounts.length === 0) {
      (0, import_loopback.writeOpenAIError)(
        res,
        401,
        "not_signed_in",
        "no WorkBuddy credential found; sign in on the desktop app (or set WORKBUDDY_AUTH_FILE)"
      );
      return;
    }
    const live = accounts.filter((account) => !pool.isDisabled(account.id));
    if (live.length === 0) {
      (0, import_loopback.writeOpenAIError)(
        res,
        403,
        "accounts_switched_off",
        "every account for this gateway is switched off in the plugin panel; switch one back on"
      );
      return;
    }
    const answer = unavailableAnswer(pool, live, Date.now(), modelId, failures);
    if (answer.retryAfterSeconds !== void 0) res.setHeader("Retry-After", String(answer.retryAfterSeconds));
    (0, import_loopback.writeOpenAIError)(res, answer.status, answer.code, answer.detail);
  }
  return {
    ready,
    port: server.port,
    baseUrl: server.baseUrl,
    close: server.close
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createWorkBuddyShim,
  unavailableAnswer
});
