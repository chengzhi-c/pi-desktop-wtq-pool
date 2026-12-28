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
var source_pool_exports = {};
__export(source_pool_exports, {
  createSourcePool: () => createSourcePool,
  sourceAccountId: () => sourceAccountId,
  sourceCredentialExpired: () => sourceCredentialExpired,
  uniqueSourceLabels: () => uniqueSourceLabels
});
module.exports = __toCommonJS(source_pool_exports);
var import_node_crypto = require("node:crypto");
var import_loopback = require("./loopback");
function sourceCredentialExpired(credential, now) {
  const expiry = credential.expiresAtMs;
  return expiry !== void 0 && expiry > 0 && expiry <= now;
}
function sourceAccountId(region, id) {
  return (0, import_node_crypto.createHash)("sha256").update(region + "\n" + id).digest("hex");
}
function uniqueSourceLabels(items, labelOf, idOf) {
  const labels = items.map((item) => labelOf(item));
  const counts = /* @__PURE__ */ new Map();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const named = items.map((item, index) => {
    const label = labels[index];
    if (counts.get(label) === 1) return label;
    const id = idOf(item).replace(/[^A-Za-z0-9]/gu, "").slice(-8);
    return id === "" ? label : `${label}#${id}`;
  });
  const namedCounts = /* @__PURE__ */ new Map();
  for (const name of named) namedCounts.set(name, (namedCounts.get(name) ?? 0) + 1);
  const used = new Map([...labels, ...named].map((name) => [name, ""]));
  const conflicts = items.map((item, index) => ({ index, id: idOf(item) })).filter(({ index, id }) => id !== "" && namedCounts.get(named[index]) !== 1 && counts.get(labels[index]) !== 1).sort((left, right) => left.id.localeCompare(right.id));
  for (const { index, id } of conflicts) {
    const base = `${labels[index]}#${(0, import_node_crypto.createHash)("sha256").update(id).digest("hex").slice(0, 8)}`;
    let name = base;
    let suffix = 2;
    while (used.has(name) && used.get(name) !== id) name = `${base}-${suffix++}`;
    named[index] = name;
    used.set(name, id);
  }
  return named;
}
function createSourcePool(host) {
  function accountStateKey(source, region, id) {
    return host.sourceRegionKey(source, region) + "\n" + id;
  }
  const sourceCreditExpiry = /* @__PURE__ */ new Map();
  function packUrgency(source, region, id, now) {
    const at = sourceCreditExpiry.get(accountStateKey(source, region, id));
    return at !== void 0 && at > now ? at : Infinity;
  }
  const sourceRotation = /* @__PURE__ */ new Map();
  const sourceFailureHold = /* @__PURE__ */ new Map();
  function noteSourceFailure(source, region, id, retryAfter, kind) {
    const stated = (0, import_loopback.retryAfterHeader)(retryAfter);
    const waitMs = stated === void 0 ? host.cooldownMs() : Number(stated) * 1e3;
    const key = accountStateKey(source, region, id);
    const until = Date.now() + waitMs;
    const current = sourceFailureHold.get(key);
    sourceFailureHold.set(key, {
      cooldownUntil: Math.max(current?.cooldownUntil ?? 0, kind === "authentication" ? 0 : until),
      authenticationUntil: Math.max(current?.authenticationUntil ?? 0, kind === "authentication" ? until : 0)
    });
  }
  function clearSourceAuthenticationFailure(source, region, id) {
    const key = accountStateKey(source, region, id);
    const current = sourceFailureHold.get(key);
    if (!current) return;
    if (current.cooldownUntil > Date.now()) current.authenticationUntil = 0;
    else sourceFailureHold.delete(key);
  }
  function sourceFailureActive(source, region, id, now) {
    const key = accountStateKey(source, region, id);
    const hold = sourceFailureHold.get(key);
    if (!hold) return false;
    if (Math.max(hold.cooldownUntil, hold.authenticationUntil) <= now) {
      sourceFailureHold.delete(key);
      return false;
    }
    return true;
  }
  function orderSourceCredentials(source, region, credentials, idOf, rotate) {
    const now = Date.now();
    const stored = host.preferredSourceAccount(source, region);
    const preferredIndex = stored === "" ? -1 : credentials.findIndex((credential) => idOf(credential) === stored);
    const preferred = preferredIndex !== -1;
    const queue = preferred ? credentials.slice(preferredIndex).concat(credentials.slice(0, preferredIndex)) : credentials.slice();
    const healthy = [], held = [], expired = [];
    for (const credential of queue) {
      if (sourceCredentialExpired(credential, now)) expired.push(credential);
      else if (sourceFailureActive(source, region, idOf(credential), now)) held.push(credential);
      else healthy.push(credential);
    }
    const distribution = host.sourceDistribution(source);
    if (!preferred && distribution === "expiry") {
      const byUrgency = (left, right) => packUrgency(source, region, idOf(left), now) - packUrgency(source, region, idOf(right), now);
      healthy.sort(byUrgency);
      held.sort(byUrgency);
    }
    const peek = rotate === "peek";
    if (rotate !== true && !peek || preferred || healthy.length < 2 || distribution !== "round-robin") {
      return healthy.concat(held, expired);
    }
    const key = host.sourceRegionKey(source, region) + "\n" + JSON.stringify(healthy.map((credential) => idOf(credential)));
    const step = (sourceRotation.get(key) ?? 0) % healthy.length;
    if (!peek) sourceRotation.set(key, step + 1);
    return healthy.slice(step).concat(healthy.slice(0, step), held, expired);
  }
  return {
    sourceCreditExpiry,
    sourceRotation,
    sourceFailureHold,
    sourceCredentialExpired,
    accountStateKey,
    noteSourceFailure,
    clearSourceAuthenticationFailure,
    orderSourceCredentials
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createSourcePool,
  sourceAccountId,
  sourceCredentialExpired,
  uniqueSourceLabels
});
