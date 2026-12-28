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
var loopback_exports = {};
__export(loopback_exports, {
  BodyTooLargeError: () => BodyTooLargeError,
  PEEK_MAX_BYTES: () => PEEK_MAX_BYTES,
  PEEK_MAX_CHUNKS: () => PEEK_MAX_CHUNKS,
  RELAY_STREAM: () => RELAY_STREAM,
  ToolArgumentProgress: () => ToolArgumentProgress,
  answerRequest: () => answerRequest,
  bearerAccepted: () => bearerAccepted,
  boundedRetryAfterSeconds: () => boundedRetryAfterSeconds,
  bridgeOpenAIStream: () => bridgeOpenAIStream,
  brokenFrameData: () => brokenFrameData,
  cancelReader: () => cancelReader,
  channelCheckRefusal: () => channelCheckRefusal,
  chatMessagesError: () => chatMessagesError,
  createLoopbackServer: () => createLoopbackServer,
  guardsPass: () => guardsPass,
  hostIsLoopback: () => hostIsLoopback,
  isJsonContentType: () => isJsonContentType,
  liftUpstreamMessage: () => liftUpstreamMessage,
  listedModels: () => listedModels,
  openAIFinishReason: () => openAIFinishReason,
  originIsLoopback: () => originIsLoopback,
  pumpToResponse: () => pumpToResponse,
  readRequestBody: () => readRequestBody,
  redactSecrets: () => redactSecrets,
  relayStreamOf: () => relayStreamOf,
  replaySource: () => replaySource,
  requestPathname: () => requestPathname,
  retryAfterHeader: () => retryAfterHeader,
  safeMessage: () => safeMessage,
  truncatedStreamReason: () => truncatedStreamReason,
  unapprovedChannelRefusal: () => unapprovedChannelRefusal,
  withRelayStream: () => withRelayStream,
  writeChunk: () => writeChunk,
  writeJson: () => writeJson,
  writeOpenAIError: () => writeOpenAIError
});
module.exports = __toCommonJS(loopback_exports);
var import_node_crypto = require("node:crypto");
var import_node_http = require("node:http");
var import_log = require("./log");
const LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
function hostnameOfHost(host) {
  let hostname = host.trim().toLowerCase();
  if (hostname.startsWith("[")) {
    const end = hostname.indexOf("]");
    return end === -1 ? hostname : hostname.slice(0, end + 1);
  }
  if (hostname.split(":").length > 2) return hostname;
  const colon = hostname.lastIndexOf(":");
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon);
  return hostname;
}
function hostIsLoopback(host) {
  if (host === void 0 || host.trim() === "") return false;
  return LOOPBACK_HOSTS.has(hostnameOfHost(host));
}
function requestPathname(raw) {
  if (raw === void 0 || raw === "") return "/";
  try {
    return new URL(raw, "http://127.0.0.1").pathname;
  } catch {
    return "/";
  }
}
function originIsLoopback(origin) {
  if (origin === void 0 || origin.trim() === "") return true;
  try {
    const { hostname } = new URL(origin);
    return LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}
function isJsonContentType(req) {
  const type = req.headers["content-type"];
  return typeof type === "string" && type.trim().toLowerCase().startsWith("application/json");
}
function bearerAccepted(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return true;
  return /^Bearer\s+(.+)$/i.test(header.trim());
}
function writeJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    // A client that sniffs the body instead of the header can be talked into
    // reading JSON as markup; every other writer here says so.
    "X-Content-Type-Options": "nosniff",
    // Nothing any of these routes answers is cacheable: a panel document, a
    // model list and an error are all reads of live state.
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload)
  });
  res.end(payload);
}
function safeMessage(error) {
  const text = error && typeof error === "object" && "message" in error && error.message ? String(error.message) : String(error);
  return redactSecrets(text).slice(0, 500);
}
function writeOpenAIError(res, status, kind, message) {
  writeJson(res, status, { error: { message: redactSecrets(message), type: kind, code: kind } });
}
const BARE_CREDENTIAL_KEYS = "access_?token|refresh_?token|id_?token|auth_?token|oauth_?token|api_?key|secret|token|uid|uin|user[-_]?id|machine[-_]?id|device[-_]?id|x-enterprise-id|x-tenant-id|cookie|set-cookie";
const CREDENTIAL_KEYS = `${BARE_CREDENTIAL_KEYS}|authorization|x-ide-token|x-refresh-token|x-api-key|x-cloudide-token|cloud-ide-jwt|cosy-key|cosy-machinetoken|cosy-machineid|cosy-user|x-user-id|x-device-id|x-machine-id|x-uid`;
const CREDENTIAL_KEY_PREFIX = `(?:\\\\{0,2}["']?)\\b(?:${CREDENTIAL_KEYS})(?:\\\\{0,2}["']?\\s*[:=]\\s*)`;
const CREDENTIAL_ARRAY_OPEN = new RegExp(`(${CREDENTIAL_KEY_PREFIX})\\\\?\\[`, "gi");
const BARE_CREDENTIAL = new RegExp(
  `((?:\\\\{0,2}["']?)\\b(?:${BARE_CREDENTIAL_KEYS})(?:\\\\{0,2}["']?\\s*[:=]\\s*\\\\{0,2}["']?))[A-Za-z0-9_+/.=-]{6,}`,
  "gi"
);
const ACCOUNT_FIELD = /(?<![\w-])(?:(?:x-)?(?:uid|uin|(?:enterprise|tenant|user|account)[-_]?id)|nickname)(?![\w-])/i;
const STRUCTURED_FIELD = new RegExp(`(?:${ACCOUNT_FIELD.source})|(?<![\\w-])(?:${CREDENTIAL_KEYS})(?![\\w-])`, "i");
const STRUCTURED_FIELD_KEY = new RegExp("^(?:" + STRUCTURED_FIELD.source + ")$", "i");
const ACCOUNT_FIELD_LINE = new RegExp(
  String.raw`(${ACCOUNT_FIELD.source}(?:\\?["'])?(?:[ \t]*[:=,][ \t]*|(?<=-id)[ \t]+))[^\r\n]*`,
  "gi"
);
function redactStructuredFields(text) {
  const fieldIndex = text.search(STRUCTURED_FIELD);
  if (fieldIndex < 0) return text;
  let start = text.search(/\{\s*["']|\[\s*["'[{]|^\s*"/);
  if (start < 0 || fieldIndex < start) {
    start = text.search(/(?<=\n)[ \t]*[\[{]/);
    if (start < 0) return text.replace(ACCOUNT_FIELD_LINE, "$1[redacted]");
  }
  const prefix = text.slice(0, start).replace(ACCOUNT_FIELD_LINE, "$1[redacted]");
  try {
    const document = JSON.parse(text.slice(start));
    let changed = false;
    const redacted = JSON.stringify(document, function(key, value) {
      const field = Array.isArray(this) && Number(key) % 2 === 1 ? this[Number(key) - 1] : key === "value" ? this.name : key;
      if (typeof field === "string" && STRUCTURED_FIELD_KEY.test(field)) {
        if (Array.isArray(value) && !ACCOUNT_FIELD.test(field)) return value;
        changed = true;
        return "[redacted]";
      }
      const replacement = typeof value === "string" ? redactStructuredFields(value) : value;
      if (replacement !== value) changed = true;
      return replacement;
    });
    return changed ? prefix + redacted : prefix + text.slice(start);
  } catch {
    return prefix + "[redacted]";
  }
}
const REDACTIONS = [
  // A scheme that carries the credential itself, in either the `Bearer <value>`
  // header form or the `"Cosy-Key":"<value>"` form a quoted JSON echo takes. This
  // runs before the bare-JWT rule below: a JWT replaced first would leave the
  // scheme rule matching the replacement's own text and print a half-redaction.
  // The value is a bounded token run, not `\S+` - the greedy form ate the rest of
  // the line, destroying the fields after it and truncating the body mid-JSON -
  // and the eight-character floor is what keeps a prose word (`invalid Bearer
  // format`) from being taken for a credential.
  [/\b(Bearer|Basic|Digest|Negotiate|NTLM|Cosy-Key|Cosy-Machineid|Cosy-Machinetoken|Cosy-User|Cloud-IDE-JWT|X-Cloudide-Token|X-Ide-Token|X-Refresh-Token|X-Api-Key|X-User-Id|x-device-id|x-machine-id|x-uid)\b([\s:="'\\]{1,6})[A-Za-z0-9_+/.=~-]{8,}/gi, "$1$2[redacted]"],
  // `authorization` alone is not in BARE_CREDENTIAL_KEYS because that rule would
  // eat the scheme word and leave the value behind (`authorization: Bearer …`
  // became `authorization: [redacted] …`). The scheme rule above covers the
  // forms that carry one; this covers the rest - an opaque value sent without a
  // scheme, which is a real shape (`{"authorization":"<opaque>"}` or a raw
  // `Authorization: <opaque>` echo) and had no rule at all.
  //
  // The value must carry a digit: a bare 8+ letter run after this key is far
  // more often prose (`Authorization: required`) than a credential, and the
  // real ones - opaque base64 payloads - carry digits. The scheme rule keeps
  // its digit-free form, because there the scheme word already says it is a
  // credential.
  [/\b(authorization|proxy-authorization)\b([\s:="'\\]{1,6})(?!(?:Bearer|Basic|Digest|Negotiate|NTLM)\b)(?=[A-Za-z0-9_+/.=~-]{8,})(?=[A-Za-z0-9_+/.=~-]*[0-9])[A-Za-z0-9_+/.=~-]+/gi, "$1$2[redacted]"],
  [/\beyJ[A-Za-z0-9_+/.=-]+(?:\.[A-Za-z0-9_+/.=-]+){0,2}/g, "[redacted token]"],
  [/\b(qoder-oauth-token-)[A-Za-z0-9_+/.=-]+/g, "$1[redacted]"],
  [/\b(rt_)[A-Za-z0-9_+/.=-]+/g, "$1[redacted]"],
  // A cookie header carries a whole credential set, not one value: the generic
  // rule stops at the first `;` and would leave every cookie after it. A quoted
  // field value ends at its closing quote when that quote ends the value;
  // anything else consumes the rest of the line, because a malformed quote
  // cannot be trusted to mark the end of a credential.
  [/\b((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[redacted]"],
  [/\b((?:set-)?cookie)\b((?:\\{0,2}["']?\s*[:=]\s*\\{0,2}))("(?:\\.|[^"\\])*"(?=\s*[,}]|$)|[^\r\n]+)/gi, "$1$2[redacted]"],
  [BARE_CREDENTIAL, "$1[redacted]"],
  // An address names an account as surely as its label does, and this text
  // reaches logs and client-facing errors. Mask it before the path rules below.
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[account]"],
  [/\b[A-Za-z]:[\\/][^\r\n"'<>|]*/g, "[redacted path]"],
  [/\\\\[^\r\n"'<>|]+/g, "[redacted path]"],
  [/(['"])(\/(?!\/)[^'"\r\n]+)\1/g, "$1[redacted path]$1"],
  // An unquoted POSIX absolute path, for the same reason the Windows rule above
  // needs no quotes. It is deliberately narrower than "anything with a slash in
  // it": the extension is required, and a segment may carry spaces but not start
  // with one, so `POST /v1/chat/completions returned 4001` and `and/or` survive
  // intact - that is the actionable half of an error and destroying it would
  // trade a path disclosure for an undiagnosable one.
  [/(?<![\w./])\/(?:[\w.@-]+(?: [\w.@-]+)*\/)+[\w.@-]+(?: [\w.@-]+)*\.[A-Za-z][\w]*/g, "[redacted path]"],
  // The exception the rule above leaves open, named rather than generalised:
  // Trae keeps its credential in `~/.trae-cn/trae-jwt-token`, which has no
  // extension and so matched nothing. The home directory it sits in is the
  // disclosure. Listing the directory is what keeps this narrow enough that
  // ordinary prose stays readable.
  [/(?<![\w./])(?:\/[\w.@-]+)*\/(?:\.trae|\.trae-cn|\.workbuddy|\.qoder)(?:\/[\w.@-]+)*\/?[^\s"'<>|]*/g, "[redacted path]"]
];
function arrayEnd(text, start) {
  let quote = "";
  let depth = 1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote !== "") {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}
function redactCredentialArrays(text) {
  let out = "";
  let cursor = 0;
  CREDENTIAL_ARRAY_OPEN.lastIndex = 0;
  for (let match = CREDENTIAL_ARRAY_OPEN.exec(text); match !== null; match = CREDENTIAL_ARRAY_OPEN.exec(text)) {
    const key = match[1];
    const bodyStart = match.index + match[0].length;
    const closed = arrayEnd(text, bodyStart);
    const stop = closed === -1 ? text.length : closed;
    if (stop === bodyStart) continue;
    out += text.slice(cursor, match.index) + key + "[redacted]";
    cursor = stop;
    CREDENTIAL_ARRAY_OPEN.lastIndex = stop;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}
const REDACT_MAX_CHARS = 16384;
function redactSecrets(text) {
  let out = text.slice(0, REDACT_MAX_CHARS);
  out = redactCredentialArrays(redactStructuredFields(out));
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}
function unapprovedChannelRefusal(text) {
  if (!/"code"\s*:\s*"?11128\b/u.test(text) && !/\bcode 11128\b/u.test(text)) return void 0;
  return channelCheckRefusal();
}
function channelCheckRefusal() {
  return "the WorkBuddy host refused this conversation at its client check (11128). That screen reads system and assistant turns for wording that belongs to a client it does not serve, so remove client-identifying text from the conversation, start a new one, or use Trae or Qoder for this prompt.";
}
function openAIFinishReason(upstream, sawToolCalls) {
  const stated = upstream === void 0 || upstream === "" || upstream === "null" ? void 0 : upstream;
  if (stated !== void 0 && stated !== "stop") return stated;
  return sawToolCalls ? "tool_calls" : "stop";
}
function listedModels(directory, listedIds) {
  if (listedIds.length === 0) return directory;
  const allowed = new Set(listedIds);
  const picked = directory.filter((model) => allowed.has(model.id));
  return picked.length > 0 ? picked : directory;
}
function liftUpstreamMessage(text) {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return redactSecrets(text);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return redactSecrets(text);
  const record = parsed;
  const error = record["error"];
  if (typeof error === "string" && error.trim() !== "") return redactSecrets(error);
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    const message = error["message"];
    if (typeof message === "string" && message.trim() !== "") return redactSecrets(message);
  }
  if (typeof record["message"] === "string" && record["message"].trim() !== "") {
    return redactSecrets(record["message"]);
  }
  return "";
}
const RETRY_AFTER_CEILING_SECONDS = 2 * 60 * 60;
function boundedRetryAfterSeconds(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return void 0;
  return Math.min(Math.ceil(seconds), RETRY_AFTER_CEILING_SECONDS);
}
function retryAfterHeader(value) {
  let seconds = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (Number.isNaN(seconds) && typeof value === "string") {
    seconds = (Date.parse(value) - Date.now()) / 1e3;
  }
  const bounded = boundedRetryAfterSeconds(seconds);
  return bounded === void 0 ? void 0 : String(bounded);
}
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024;
const BODY_DRAIN_GRACE_MS = 1e4;
class BodyTooLargeError extends Error {
}
function readRequestBody(req, limitBytes = REQUEST_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function refuse() {
      reject(new BodyTooLargeError("request body too large"));
      chunks.length = 0;
      const grace = setTimeout(() => {
        if (!req.destroyed) req.destroy();
      }, BODY_DRAIN_GRACE_MS);
      grace.unref();
      const done = () => {
        clearTimeout(grace);
        if (!req.destroyed) req.destroy();
      };
      req.once("end", done);
      req.once("error", done);
    }
    const declared = Number(req.headers?.["content-length"]);
    if (Number.isFinite(declared) && declared > limitBytes) return refuse();
    req.on("data", (chunk) => {
      if (size > limitBytes) return;
      size += chunk.length;
      if (size > limitBytes) return refuse();
      chunks.push(chunk);
    });
    req.once("end", () => {
      if (size <= limitBytes) resolve(Buffer.concat(chunks, size));
    });
    req.once("error", reject);
  });
}
function chatMessagesError(value) {
  if (!Array.isArray(value) || value.length === 0) return "messages must be a non-empty array";
  return void 0;
}
async function answerRequest(res, handle, log, answerFailure) {
  res.on("error", (error) => {
    log?.warn?.(import_log.LOG_PREFIX + ": response socket closed mid-write", error);
  });
  try {
    await handle();
  } catch (error) {
    log?.warn?.(import_log.LOG_PREFIX + ": request failed", error);
    const answer = answerFailure ?? ((target, caught) => {
      if (caught instanceof BodyTooLargeError) {
        writeOpenAIError(target, 413, "request_too_large", caught.message);
      } else {
        writeOpenAIError(target, 500, "internal", safeMessage(caught));
      }
    });
    try {
      if (!res.headersSent) answer(res, error);
      else res.end();
    } catch (writeError) {
      log?.warn?.(import_log.LOG_PREFIX + ": could not answer a failed request", writeError);
    }
  }
}
const PEEK_MAX_CHUNKS = 64;
const PEEK_MAX_BYTES = 262144;
const RELAY_STREAM = Symbol.for("wtq-pool.relay-stream");
function withRelayStream(response, stream) {
  Object.defineProperty(response, RELAY_STREAM, { value: stream, enumerable: false });
  return response;
}
function relayStreamOf(response) {
  const attached = response[RELAY_STREAM];
  if (attached !== void 0) return attached;
  if (response.body === null) throw new Error("response carries no body");
  return response.body;
}
async function writeChunk(res, chunk) {
  if (res.destroyed || res.writableEnded) return;
  if (res.write(Buffer.from(chunk))) return;
  if (res.destroyed) return;
  await new Promise((resolve) => {
    const wake = () => {
      res.off("drain", wake);
      res.off("close", wake);
      resolve();
    };
    res.once("drain", wake);
    res.once("close", wake);
  });
}
async function pumpToResponse(source, res) {
  const reader = source.getReader();
  const releaseLock = () => {
    try {
      reader.releaseLock();
    } catch {
    }
  };
  if (res.destroyed || res.writableEnded) {
    await reader.cancel().catch(() => {
    });
    releaseLock();
    return;
  }
  const cancel = () => {
    void reader.cancel().catch(() => {
    });
  };
  res.once("close", cancel);
  try {
    for (; ; ) {
      const next = await reader.read();
      if (next.done) break;
      await writeChunk(res, next.value);
      if (res.destroyed || res.writableEnded) break;
    }
  } finally {
    res.off("close", cancel);
    releaseLock();
  }
  if (res.writable && !res.destroyed) res.end();
}
function cancelReader(reader, reason) {
  void reader.cancel(reason).catch(() => {
  });
  reader.releaseLock();
}
function replaySource(buffered, reader, ended, pendingRead) {
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      const bytes = buffered[index++];
      if (bytes !== void 0) {
        controller.enqueue(bytes);
        return;
      }
      try {
        const next = ended ? void 0 : await (pendingRead ?? reader.read());
        pendingRead = void 0;
        if (next && !next.done) {
          controller.enqueue(next.value);
          return;
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      reader.releaseLock();
    },
    cancel(reason) {
      cancelReader(reader, reason);
    }
  });
}
const OPENAI_ENCODER = new TextEncoder();
function createBackpressureGate() {
  let wakeRoom;
  const wake = () => wakeRoom?.();
  return {
    wait: () => new Promise((resolve) => {
      const timer = setTimeout(wake, 50);
      wakeRoom = () => {
        clearTimeout(timer);
        wakeRoom = void 0;
        resolve();
      };
    }),
    wake
  };
}
function createKeepaliveWriter() {
  let lastKeepaliveAt = 0;
  return (controller) => {
    const now = Date.now();
    if (now - lastKeepaliveAt < 1e4) return;
    lastKeepaliveAt = now;
    controller.enqueue(OPENAI_ENCODER.encode(": keepalive\n\n"));
  };
}
const TAIL_GRACE_MS = 1e3;
function bridgeOpenAIStream(source, model, options, decode) {
  const context = {
    id: options.id ?? `chatcmpl-${(0, import_node_crypto.randomUUID)().replaceAll("-", "").slice(0, 24)}`,
    object: "chat.completion.chunk",
    created: options.created ?? Math.floor(Date.now() / 1e3),
    model
  };
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const backpressure = createBackpressureGate();
  const keepalive = createKeepaliveWriter();
  const tools = new ToolArgumentProgress();
  const pending = [];
  let started = false;
  let output = false;
  let unreadableFrame = false;
  let finish;
  let usage;
  let tail;
  let closed = false;
  const stop = (reason) => {
    closed = true;
    clearTimeout(tail);
    backpressure.wake();
    cancelReader(reader, reason);
  };
  return new ReadableStream({
    start(controller) {
      const emit = (choices, extra) => {
        const frame = JSON.stringify({ ...context, choices, ...extra });
        controller.enqueue(OPENAI_ENCODER.encode(`data: ${frame}

`));
      };
      const chunk = (delta, finishReason = null) => {
        emit([{ index: 0, delta, finish_reason: finishReason }]);
      };
      const write = (delta) => {
        if (!started) {
          started = true;
          chunk({ role: "assistant", content: "" });
        }
        chunk(delta);
      };
      const end = (message) => {
        if (closed) return;
        stop();
        const error = message ?? truncatedStreamReason({
          output,
          completed: finish !== void 0,
          unreadableFrame,
          openToolArguments: tools.incomplete(finish === "tool_calls")
        });
        if (error !== void 0) {
          emit([], { error: { message: redactSecrets(error), type: "upstream_error" } });
        } else {
          for (const delta of pending) write(delta);
        }
        const reason = error === void 0 ? openAIFinishReason(finish, pending.length > 0) : "stop";
        chunk({}, reason);
        if (usage !== void 0) emit([], { usage });
        controller.enqueue(OPENAI_ENCODER.encode("data: [DONE]\n\n"));
        controller.close();
      };
      void (async () => {
        try {
          while (!closed) {
            const { value, done } = await reader.read();
            if (closed) return;
            for (const frame of decode(decoder.decode(value, { stream: !done }), done)) {
              if (frame === "done") {
                finish ??= "stop";
                return end();
              }
              if (frame === "unreadable") unreadableFrame = true;
              else if (frame === "keepalive") keepalive(controller);
              else if ("usage" in frame) usage = frame.usage;
              else if ("finish" in frame) finish ??= frame.finish;
              else if (finish === void 0) {
                const { delta } = frame;
                if (tools.add(delta["tool_calls"])) {
                  const { tool_calls, ...visible } = delta;
                  pending.push({ tool_calls });
                  if (Object.keys(visible).length > 0) write(visible);
                  output = true;
                } else {
                  if (typeof delta["content"] === "string" && delta["content"] !== "") output = true;
                  write(delta);
                }
              }
            }
            if (done || finish !== void 0 && usage !== void 0) return end();
            if (finish !== void 0) {
              tail ??= setTimeout(end, TAIL_GRACE_MS);
              continue;
            }
            while (!closed && (controller.desiredSize ?? 1) <= 0) await backpressure.wait();
          }
        } catch (error) {
          if (closed) return;
          if (!(error instanceof Error && error.name === "AbortError")) {
            try {
              options.onFailure?.(error);
            } catch {
            }
          }
          end(error instanceof Error ? error.message : String(error));
        }
      })();
    },
    pull() {
      backpressure.wake();
    },
    cancel: stop
  });
}
function guardsPass(req, res) {
  if (!hostIsLoopback(req.headers.host)) {
    writeOpenAIError(res, 403, "host_not_allowed", "Host header must name the loopback interface");
    return false;
  }
  if (!originIsLoopback(req.headers.origin)) {
    writeOpenAIError(res, 403, "origin_not_allowed", "Origin must be a loopback origin");
    return false;
  }
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "" && site !== "same-origin" && site !== "same-site" && site !== "none") {
    writeOpenAIError(res, 403, "origin_not_allowed", "cross-site request to a loopback gateway");
    return false;
  }
  if (!bearerAccepted(req)) {
    writeOpenAIError(res, 401, "unauthorized", "missing or invalid Authorization bearer");
    return false;
  }
  return true;
}
function createLoopbackServer(options) {
  const server = (0, import_node_http.createServer)((req, res) => {
    void answerRequest(res, () => options.handle(req, res), options.logger);
  });
  const ready = new Promise((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.listen(options.port ?? 0, "127.0.0.1");
  server.on("error", (error) => {
    options.logger?.warn?.(import_log.LOG_PREFIX + ": " + options.label + " server error", safeMessage(error));
  });
  return {
    ready,
    /** The bound port, or 0 before `listening` (or after close). */
    port: () => {
      const address = server.address();
      return address === null || typeof address === "string" ? 0 : address.port;
    },
    baseUrl: () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error(options.label + " has no listening address");
      }
      return `http://127.0.0.1:${address.port}`;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
function brokenFrameData(data) {
  if (typeof data !== "string") return false;
  const trimmed = data.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(trimmed);
    return false;
  } catch {
    return true;
  }
}
class ToolArgumentProgress {
  parts = /* @__PURE__ */ new Map();
  malformed = false;
  add(toolCalls) {
    if (toolCalls == null) return false;
    if (!Array.isArray(toolCalls)) {
      this.malformed = true;
      return true;
    }
    for (const [position, raw] of toolCalls.entries()) {
      const call = raw;
      if (!call || typeof call !== "object") {
        this.malformed = true;
        continue;
      }
      const index = typeof call.index === "number" && Number.isInteger(call.index) ? call.index : position;
      const part = this.parts.get(index) ?? { named: false, text: "" };
      const fn = call.function;
      if (typeof fn?.name === "string" && fn.name.trim() !== "") part.named = true;
      if (typeof fn?.arguments === "string") part.text += fn.arguments;
      else if (fn?.arguments !== void 0) this.malformed = true;
      this.parts.set(index, part);
    }
    return toolCalls.length > 0;
  }
  incomplete(expectsTool) {
    if (this.malformed || expectsTool && this.parts.size === 0) return true;
    for (const { named, text } of this.parts.values()) {
      if (!named) return true;
      try {
        const args = JSON.parse(text);
        if (args === null || typeof args !== "object" || Array.isArray(args)) return true;
      } catch {
        return true;
      }
    }
    return false;
  }
}
function truncatedStreamReason(ending) {
  if (ending.openToolArguments) return "\u4E0A\u6E38\u56DE\u7B54\u5728\u5DE5\u5177\u53C2\u6570\u5199\u5B8C\u524D\u4E2D\u65AD\u3002";
  if (ending.unreadableFrame) return "\u4E0A\u6E38\u56DE\u7B54\u5728\u4F20\u8F93\u4E2D\u635F\u574F\u3002";
  if (ending.completed) return void 0;
  return ending.output ? "\u4E0A\u6E38\u56DE\u7B54\u4E2D\u65AD\uFF0C\u672A\u6536\u5230\u7ED3\u675F\u6807\u8BB0\u3002" : "\u4E0A\u6E38\u56DE\u7B54\u5728\u8F93\u51FA\u5185\u5BB9\u524D\u4E2D\u65AD\u3002";
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BodyTooLargeError,
  PEEK_MAX_BYTES,
  PEEK_MAX_CHUNKS,
  RELAY_STREAM,
  ToolArgumentProgress,
  answerRequest,
  bearerAccepted,
  boundedRetryAfterSeconds,
  bridgeOpenAIStream,
  brokenFrameData,
  cancelReader,
  channelCheckRefusal,
  chatMessagesError,
  createLoopbackServer,
  guardsPass,
  hostIsLoopback,
  isJsonContentType,
  liftUpstreamMessage,
  listedModels,
  openAIFinishReason,
  originIsLoopback,
  pumpToResponse,
  readRequestBody,
  redactSecrets,
  relayStreamOf,
  replaySource,
  requestPathname,
  retryAfterHeader,
  safeMessage,
  truncatedStreamReason,
  unapprovedChannelRefusal,
  withRelayStream,
  writeChunk,
  writeJson,
  writeOpenAIError
});
