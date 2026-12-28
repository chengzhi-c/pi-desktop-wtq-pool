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
var gateway_common_exports = {};
__export(gateway_common_exports, {
  createDirectoryCache: () => createDirectoryCache,
  forwardGatewayResponse: () => forwardGatewayResponse
});
module.exports = __toCommonJS(gateway_common_exports);
var import_loopback = require("./loopback");
var import_log = require("./log");
function createDirectoryCache(options) {
  let cachedModels = [];
  let catalogAt = 0;
  let catalogFailedAt = 0;
  let catalogErrorText = "";
  let catalogInFlight;
  async function get(force = false) {
    const fresh = Date.now() - catalogAt < options.ttlMs;
    if (!force && fresh && cachedModels.length > 0) return cachedModels;
    if (catalogInFlight !== void 0) {
      if (!force || catalogInFlight.force) return catalogInFlight.promise;
      await catalogInFlight.promise.catch(() => {
      });
      return get(true);
    }
    if (!force && catalogFailedAt > 0 && Date.now() - catalogFailedAt < options.failureBackoffMs) {
      if (cachedModels.length > 0) return cachedModels;
      throw new Error(`${options.label} model directory read failed recently, backing off: ${catalogErrorText}`);
    }
    const promise = (async () => {
      try {
        let current = await options.credentials();
        if (current.length === 0) throw new Error(`no ${options.label} sign-in found on this machine`);
        const ids = new Set(current.map(options.credentialId));
        let lastError;
        for (const id of ids) {
          current ??= await options.credentials();
          options.signal.throwIfAborted();
          const credential = current.find((candidate) => options.credentialId(candidate) === id);
          if (credential === void 0) continue;
          try {
            const read = await options.fetch(
              credential,
              AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)])
            );
            options.signal.throwIfAborted();
            cachedModels = options.merge(cachedModels, read);
            catalogAt = Date.now();
            catalogFailedAt = 0;
            return cachedModels;
          } catch (error) {
            options.signal.throwIfAborted();
            lastError = error;
            current = void 0;
          }
        }
        throw lastError ?? new Error(`no ${options.label} sign-in could read the model directory`);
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
  return {
    get,
    current: () => cachedModels,
    errorText: () => catalogErrorText
  };
}
function forwardGatewayResponse(relayed, res, watcher, label, logger) {
  if (watcher.signal.aborted) {
    void (0, import_loopback.relayStreamOf)(relayed).cancel().catch(() => {
    });
    return false;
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
    if (!aborted) logger?.warn?.(`${import_log.LOG_PREFIX}: ${label} relay stream failed mid-flight`, error instanceof Error ? error.name : "unknown error");
    if (res.writable) res.end();
  });
  return true;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createDirectoryCache,
  forwardGatewayResponse
});
