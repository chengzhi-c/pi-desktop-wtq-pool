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
var trae_gateway_exports = {};
__export(trae_gateway_exports, {
  createTraeGateway: () => createTraeGateway
});
module.exports = __toCommonJS(trae_gateway_exports);
var import_loopback = require("./loopback");
var import_trae_upstream = require("./trae-upstream");
var import_trae_shim = require("./trae-shim");
var import_log = require("./log");
const MODELS_TTL_MS = 10 * 60 * 1e3;
const MODELS_TIMEOUT_MS = 3e4;
const CATALOG_FAILURE_BACKOFF_MS = 3e4;
function functionMapOf(models) {
  const map = /* @__PURE__ */ new Map();
  for (const model of models) {
    if (model.function !== void 0 && model.function !== "") map.set(model.id, model.function);
  }
  return map;
}
function capabilityMapOf(models) {
  const map = /* @__PURE__ */ new Map();
  for (const model of models) {
    map.set(model.id, model.reasoning ?? { supported: [] });
  }
  return map;
}
function functionGone(status, kind, message) {
  if (kind === "not_found") return true;
  if (status !== 400) return false;
  return /"code"\s*:\s*"?4001\b/.test(message) || /\bcode 4001\b/.test(message);
}
function createTraeGateway(options) {
  const logger = options.logger;
  const shutdown = new AbortController();
  let cachedModels = [];
  let catalogAt = 0;
  let catalogFailedAt = 0;
  let catalogErrorText = "";
  let catalogInFlight;
  async function directoryCredentials() {
    const credentials = await options.credentials();
    return credentials.filter((credential) => credential.accessToken !== "");
  }
  function clientFor(credential) {
    return new import_trae_upstream.TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => options.identity(credential),
      ...options.fetchImpl === void 0 ? {} : { fetchImpl: options.fetchImpl }
    });
  }
  async function models(force = false) {
    const fresh = Date.now() - catalogAt < MODELS_TTL_MS;
    if (!force && fresh && cachedModels.length > 0) return cachedModels;
    if (catalogInFlight !== void 0) {
      if (!force || catalogInFlight.force) return catalogInFlight.promise;
      await catalogInFlight.promise.catch(() => {
      });
      return models(true);
    }
    if (!force && catalogFailedAt > 0 && Date.now() - catalogFailedAt < CATALOG_FAILURE_BACKOFF_MS) {
      if (cachedModels.length > 0) return cachedModels;
      throw new Error(`Trae model directory read failed recently, backing off: ${catalogErrorText}`);
    }
    const promise = (async () => {
      try {
        const candidates = await directoryCredentials();
        if (candidates.length === 0) throw new Error("no Trae sign-in found on this machine");
        let lastError;
        for (const credential of candidates) {
          shutdown.signal.throwIfAborted();
          try {
            const read = await clientFor(credential).fetchModels(
              AbortSignal.any([shutdown.signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)])
            );
            cachedModels = read.partial ? (0, import_trae_upstream.mergeTraeDirectory)(cachedModels, read.models, read.failedFunctions) : read.models;
            catalogAt = Date.now();
            catalogFailedAt = 0;
            return cachedModels;
          } catch (error) {
            lastError = error;
          }
        }
        throw lastError ?? new Error("no Trae sign-in could read the model directory");
      } catch (error) {
        catalogFailedAt = Date.now();
        catalogErrorText = error instanceof Error ? error.message : String(error);
        throw error;
      }
    })();
    const entry = { promise, force };
    catalogInFlight = entry;
    return promise.finally(() => {
      if (catalogInFlight === entry) catalogInFlight = void 0;
    });
  }
  async function chatCompletions(req, res) {
    if (!(0, import_loopback.isJsonContentType)(req)) {
      (0, import_loopback.writeOpenAIError)(res, 415, "unsupported_media_type", "Content-Type must be application/json");
      return;
    }
    const watcher = new AbortController();
    res.on("close", () => watcher.abort());
    const raw = (await (0, import_loopback.readRequestBody)(req)).toString("utf8");
    let model = "";
    let bodyIsJson = true;
    try {
      model = JSON.parse(raw)["model"] ?? "";
    } catch {
      bodyIsJson = false;
    }
    if (!bodyIsJson) {
      (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "body is not valid JSON");
      return;
    }
    if (typeof model !== "string" || model.trim() === "") {
      (0, import_loopback.writeOpenAIError)(res, 400, "invalid_request_error", "model is required");
      return;
    }
    model = model.trim();
    const directory = await models().catch(() => cachedModels);
    if (watcher.signal.aborted) return;
    let functions = functionMapOf(directory);
    if (functions.size === 0) functions = functionMapOf(cachedModels);
    if (functions.size === 0) {
      (0, import_loopback.writeOpenAIError)(
        res,
        503,
        "upstream_unavailable",
        catalogErrorText !== "" ? catalogErrorText : "Trae model directory is not available yet"
      );
      return;
    }
    if (!directory.some((entry2) => entry2.id === model) && !cachedModels.some((entry2) => entry2.id === model)) {
      (0, import_loopback.writeOpenAIError)(res, 404, "not_found", `model not in the Trae directory: ${model}`);
      return;
    }
    const published = options.publishedWindowOf?.(model);
    const entry = directory.find((row) => row.id === model) ?? cachedModels.find((row) => row.id === model);
    const serving = entry === void 0 ? void 0 : (0, import_trae_upstream.traeVariantFor)(entry, published);
    const functionOrder = [];
    const pushFunction = (name) => {
      if (name !== void 0 && name !== "" && !functionOrder.includes(name)) functionOrder.push(name);
    };
    pushFunction(serving?.function ?? functions.get(model));
    const target = published ?? entry?.contextWindow;
    if (entry !== void 0 && target !== void 0) {
      const reach = (row) => Math.max(row.contextWindow ?? 0, row.maxContextWindow ?? 0);
      const answering = [...entry.variants ?? []].sort((a, b) => {
        const fits = (row) => reach(row) >= target ? 1 : 0;
        return fits(b) - fits(a) || reach(b) - reach(a) || (b.maxTokens ?? 0) - (a.maxTokens ?? 0);
      });
      for (const row of answering) pushFunction(row.function);
    }
    let credentials;
    try {
      credentials = (await options.credentials("chat")).filter((credential) => credential.accessToken !== "");
    } catch (error) {
      (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", String(error instanceof Error ? error.message : error));
      return;
    }
    if (credentials.length === 0) {
      (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", "no Trae sign-in found on this machine");
      return;
    }
    if (watcher.signal.aborted) return;
    const capabilities = capabilityMapOf([...cachedModels, ...directory]);
    const attemptOnce = async (credential, functionName) => {
      const variant = entry?.variants?.find((row) => row.function === functionName) ?? serving;
      const result = await clientFor(credential).chatStream(
        raw,
        watcher.signal,
        functionName,
        capabilities.get(model),
        void 0,
        // Max mode is asked for only when the published window is above the tier
        // this function serves: that is the case the host sized its budget for.
        // The window has to be *stated* for that comparison to mean anything: a
        // row that names only an output budget has no default tier to exceed, and
        // reading it as 0 put the Max flag on every request to it.
        published !== void 0 && variant?.contextWindow !== void 0 && published > variant.contextWindow
      );
      if (!result.ok) return { ok: false, status: result.status, message: result.message, kind: result.kind, retryAfter: result.retryAfter };
      let relayed2;
      try {
        relayed2 = await (0, import_trae_shim.openTraeResponse)(result.response, model, {
          onFailure: (error) => {
            const failure = error.traeFailure;
            logger?.warn?.(
              import_log.LOG_PREFIX + ": trae relay stream failed mid-flight",
              failure?.code === void 0 ? error instanceof Error ? error.name : "unknown error" : `code ${failure.code}`
            );
            if (!(error instanceof Error && error.name === "AbortError") && !watcher.signal.aborted) {
              const failure2 = error.traeFailure;
              if (failure2 !== void 0) {
                const classified = (0, import_trae_shim.classifyTraeFailure)(failure2);
                options.onAttemptFailure?.(credential, {
                  kind: classified.kind,
                  ...classified.retryAfterSeconds === void 0 ? {} : { retryAfter: String(classified.retryAfterSeconds) }
                });
              } else {
                options.onAttemptFailure?.(credential, {});
              }
            }
          }
        });
      } catch (error) {
        const gone = watcher.signal.aborted || error instanceof Error && error.name === "AbortError";
        if (gone) return { ok: false, status: 0, kind: "aborted", message: "the caller went away while the answer was being read" };
        return { ok: false, status: 0, kind: "server", message: `relay read failed: ${String(error instanceof Error ? error.message : error)}` };
      }
      if (relayed2.status !== 200) {
        const detail = await relayed2.text().catch(() => "");
        const failedKind = relayed2.headers.get(import_trae_shim.TRAE_FAILURE_KIND_HEADER);
        return {
          ok: false,
          status: relayed2.status,
          message: detail,
          retryAfter: relayed2.headers.get("retry-after"),
          ...failedKind === null ? {} : { kind: failedKind }
        };
      }
      return { ok: true, relayed: relayed2 };
    };
    const rotates = (status, kind) => {
      if (kind === "aborted") return false;
      if (status === 0) return true;
      return kind === "authentication" || kind === "soft_rate" || kind === "hard_credit" || kind === "empty_stream" || status === 401 || status === 402 || status === 429;
    };
    let opened;
    for (let index = 0; index < credentials.length; index += 1) {
      if (watcher.signal.aborted) return;
      const credential = credentials[index];
      if (credential === void 0) continue;
      let attempt = await attemptOnce(credential, functionOrder[0]);
      for (let candidate = 1; candidate < functionOrder.length; candidate += 1) {
        if (attempt.ok) break;
        if (!functionGone(attempt.status, attempt.kind, attempt.message)) break;
        logger?.warn?.(`${import_log.LOG_PREFIX}: ${model} is refused by ${functionOrder[candidate - 1]} (http ${attempt.status}); trying ${functionOrder[candidate]}`);
        attempt = await attemptOnce(credential, functionOrder[candidate]);
      }
      if (attempt.ok) {
        opened = attempt;
        break;
      }
      opened = attempt;
      if (!rotates(attempt.status, attempt.kind)) break;
      options.onAttemptFailure?.(credential, {
        kind: attempt.kind,
        ...attempt.retryAfter === void 0 ? {} : { retryAfter: attempt.retryAfter }
      });
      if (index < credentials.length - 1) {
        logger?.warn?.(
          `${import_log.LOG_PREFIX}: trae sign-in failed on ${model} (http ${attempt.status}); rotating`
        );
      }
    }
    if (opened === void 0 || !opened.ok) {
      if (opened !== void 0 && opened.kind === "aborted") return;
      const status = opened?.status ?? 502;
      const retryAfter = (0, import_loopback.retryAfterHeader)(opened?.retryAfter);
      if (retryAfter !== void 0) res.setHeader("Retry-After", retryAfter);
      const lifted = (0, import_loopback.liftUpstreamMessage)(opened?.message ?? "");
      (0, import_loopback.writeOpenAIError)(
        res,
        // A transport failure reports status 0; `writeHead(0)` throws, and the
        // answer the client gets is a 500 about the status code rather than the
        // refusal it can act on.
        status === 0 ? 502 : status,
        "upstream_error",
        lifted === "" ? "Trae SOLO refused the request" : lifted
      );
      return;
    }
    const relayed = opened.relayed;
    if (watcher.signal.aborted) {
      void (0, import_loopback.relayStreamOf)(relayed).cancel().catch(() => {
      });
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.flushHeaders();
    void (0, import_loopback.pumpToResponse)((0, import_loopback.relayStreamOf)(relayed), res).catch((error) => {
      const aborted = watcher.signal.aborted || error instanceof Error && error.name === "AbortError";
      if (!aborted) {
        logger?.warn?.(import_log.LOG_PREFIX + ": trae relay stream failed mid-flight", error instanceof Error ? error.name : "unknown error");
      }
      if (res.writable) res.end();
    });
  }
  async function handle(req, res) {
    if (!(0, import_loopback.guardsPass)(req, res)) return;
    const url = (0, import_loopback.requestPathname)(req.url);
    if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
      const credentials = await options.credentials().catch(() => []);
      (0, import_loopback.writeJson)(res, 200, { ok: true, source: "trae", credentials: credentials.length, models: cachedModels.length });
      return;
    }
    if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
      const force = req.headers["cache-control"] === "no-cache";
      let served;
      try {
        served = await models(force);
      } catch (error) {
        served = cachedModels;
        if (force || served.length === 0) {
          (0, import_loopback.writeOpenAIError)(res, 503, "upstream_unavailable", String(error instanceof Error ? error.message : error));
          return;
        }
        logger?.warn?.(import_log.LOG_PREFIX + ": trae directory refresh failed; serving the cached roster");
      }
      const ids = options.listedIds?.();
      const listed = ids === void 0 ? served : (0, import_loopback.listedModels)(served, ids);
      (0, import_loopback.writeJson)(res, 200, {
        object: "list",
        data: listed.map((model) => ({ id: model.id, object: "model", created: 0, owned_by: "trae" }))
      });
      return;
    }
    if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
      await chatCompletions(req, res);
      return;
    }
    (0, import_loopback.writeOpenAIError)(res, 404, "not_found", `no such route: ${req.method} ${url}`);
  }
  const server = (0, import_loopback.createLoopbackServer)({ port: options.port, label: "trae gateway", handle, logger });
  const ready = server.ready;
  const port = server.port;
  const baseUrl = server.baseUrl;
  return {
    ready,
    baseUrl,
    port,
    models: () => cachedModels,
    close: async () => {
      shutdown.abort();
      await server.close();
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createTraeGateway
});
