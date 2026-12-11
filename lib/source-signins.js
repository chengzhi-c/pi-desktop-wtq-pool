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
var source_signins_exports = {};
__export(source_signins_exports, {
  SourceSignInStore: () => SourceSignInStore,
  parseSourceSignIns: () => parseSourceSignIns,
  sourceSignInId: () => sourceSignInId,
  sourceSignInRegion: () => sourceSignInRegion
});
module.exports = __toCommonJS(source_signins_exports);
var import_node_crypto = require("node:crypto");
var import_promises = require("node:fs/promises");
var import_node_path = require("node:path");
var import_file_lock = require("./file-lock");
var import_qoder_credentials = require("./qoder-credentials");
var import_trae_discovery = require("./trae-discovery");
var import_source_pool = require("./source-pool");
var import_source_login = require("./source-login");
const REFRESH_MARGIN_MS = 5 * 6e4;
const REFRESH_RETRY_MS = 5 * 6e4;
function sourceSignInRegion(credential) {
  return "token" in credential ? credential.region : (0, import_trae_discovery.traeRegionOfCredential)(credential);
}
function sourceSignInId(credential) {
  return "token" in credential ? (0, import_source_pool.sourceAccountId)(credential.region, credential.userID) : (0, import_source_pool.sourceAccountId)((0, import_trae_discovery.traeRegionOfCredential)(credential), (0, import_trae_discovery.traeAccountKey)(credential));
}
function accessToken(credential) {
  return "token" in credential ? credential.token : credential.accessToken;
}
function parseSourceSignIns(source, text, region) {
  return parseStored(source, text, region, false);
}
function parseStored(source, text, region, stored) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Account import is not valid JSON");
  }
  const envelope = parsed;
  const values = Array.isArray(parsed) ? parsed : Array.isArray(envelope?.credentials) ? envelope.credentials : [parsed];
  return values.map((raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Account import contains an invalid credential");
    const value = raw;
    const explicit = stored && value["explicit"] === true ? { explicit: true } : {};
    const refreshToken = typeof value["refresh_token"] === "string" ? value["refresh_token"] : typeof value["refreshToken"] === "string" ? value["refreshToken"] : void 0;
    const refreshExpiresAtMs = (0, import_source_login.sourceExpiryMs)(value["refreshExpiresAtMs"] ?? value["refreshTokenExpiresAt"] ?? value["refresh_token_expires_at"]);
    if (source === "qoder") {
      const bucket = value["region"] ?? region;
      if (bucket !== "cn" && bucket !== "global") throw new Error("Qoder account region must be cn or global");
      const credential2 = (0, import_qoder_credentials.parseQoderAuthSession)(JSON.stringify({
        ...value,
        expiresAt: value["expiresAtMs"] ?? value["expiresAt"] ?? value["expires_at"]
      }));
      if (!credential2 || !credential2.token.trim() || !credential2.userID.trim()) throw new Error("Qoder import needs a token and user ID");
      const machineID = value["machineID"] ?? value["machineId"] ?? value["machine_id"];
      return {
        ...credential2,
        region: bucket,
        refreshToken,
        refreshExpiresAtMs,
        ...explicit,
        ...typeof machineID === "string" && machineID.trim() !== "" ? { machineID } : {}
      };
    }
    const edition = value["edition"] ?? (region === "ai" ? "sg" : "cn");
    if (!["cn", "sg", "solo", "solo-sg"].includes(String(edition))) throw new Error("Trae account edition is invalid");
    const account = typeof value["account"] === "object" && value["account"] !== null && !Array.isArray(value["account"]) ? value["account"] : {};
    const credential = (0, import_trae_discovery.normalizeTraeCredential)({
      ...value,
      token: value["accessToken"] ?? value["access_token"] ?? value["token"],
      expiredAt: value["expiresAtMs"] ?? value["expiredAt"] ?? value["expiresAt"] ?? value["expires_at"],
      refreshExpiredAt: value["refreshExpiresAtMs"] ?? value["refreshExpiredAt"] ?? value["refreshExpiresAt"] ?? value["refresh_token_expires_at"],
      account: {
        ...account,
        username: account["username"] || value["accountName"] || value["user_name"] || value["username"],
        email: account["email"] || value["email"] || value["user_email"]
      },
      refreshToken: value["refreshToken"] ?? value["refresh_token"],
      userId: value["userId"] ?? value["user_id"]
    }, edition, value["source"] === "cli" ? "cli" : "desktop");
    if (!credential || !credential.accessToken.trim() || !credential.userId.trim()) throw new Error("Trae import needs a token and user ID");
    return { ...credential, ...explicit };
  });
}
class SourceSignInStore {
  constructor(dataPath, fetchImpl = fetch) {
    this.fetchImpl = fetchImpl;
    this.directory = (0, import_node_path.join)(dataPath, "source-signins");
  }
  directory;
  refreshing = /* @__PURE__ */ new Map();
  failures = /* @__PURE__ */ new Map();
  file(source) {
    return (0, import_node_path.join)(this.directory, `${source}.json`);
  }
  async read(source) {
    let text;
    try {
      text = await (0, import_promises.readFile)(this.file(source), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    try {
      return parseStored(source, text, void 0, true);
    } catch {
      throw Object.assign(new Error(`Saved ${source} accounts are unreadable; restore the account file from a backup or move it aside and import the accounts again`), {
        code: "SOURCE_SIGNINS_CORRUPT"
      });
    }
  }
  async update(source, change) {
    await (0, import_promises.mkdir)(this.directory, { recursive: true, mode: 448 });
    const file = this.file(source);
    await (0, import_file_lock.withFileLock)(`${file}.lock`, async () => {
      const entries = change(await this.read(source));
      const temporary = `${file}.${(0, import_node_crypto.randomUUID)()}.tmp`;
      try {
        await (0, import_promises.writeFile)(temporary, JSON.stringify({ version: 1, credentials: entries }), { flag: "wx", mode: 384 });
        await (0, import_file_lock.replaceFile)(temporary, file);
      } finally {
        await (0, import_promises.unlink)(temporary).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    });
  }
  /**
   * Store the copies the user supplied by import or browser authorization.
   * `explicit` keeps them ahead of automatic desktop merges: a saved token can be
   * revoked long before its recorded expiry, so a later expiry proves nothing.
   */
  save(source, credentials) {
    return this.store(source, credentials, true);
  }
  /**
   * Discovery includes dormant desktop slots as well as the current login.
   * Keep viable saved copies unless the desktop copy is demonstrably newer.
   */
  saveDiscovered(source, credentials) {
    return this.store(source, credentials, false);
  }
  async store(source, credentials, explicit) {
    const valid = credentials.filter((item) => ("token" in item ? item.userID : item.userId).trim() !== "");
    const skipped = credentials.length - valid.length;
    if (explicit && skipped > 0) throw new Error("Saved accounts require a user ID");
    const copies = parseSourceSignIns(source, JSON.stringify(valid));
    const ids = new Set(copies.map(sourceSignInId));
    if (copies.length === 0) return { count: 0, skipped };
    const replaced = [];
    await this.update(source, (entries) => {
      const merged = new Map(entries.map((item) => [sourceSignInId(item), item]));
      for (const item of copies) {
        const id = sourceSignInId(item);
        const saved = merged.get(id);
        if (!explicit && saved && this.preferSaved(source, saved, item)) continue;
        merged.set(id, explicit ? { ...item, explicit } : item);
        replaced.push(id);
      }
      return [...merged.values()];
    });
    for (const id of replaced) this.failures.delete(`${source}:${id}`);
    return { count: ids.size, skipped };
  }
  async remove(source, id) {
    await this.update(source, (entries) => entries.filter((item) => sourceSignInId(item) !== id));
    this.failures.delete(`${source}:${id}`);
  }
  async renew(source, credential, signal) {
    const id = sourceSignInId(credential);
    const key = `${source}:${id}`;
    const due = (item) => !!item.refreshToken && item.expiresAtMs > 0 && item.expiresAtMs <= Date.now() + REFRESH_MARGIN_MS && (!item.refreshExpiresAtMs || item.refreshExpiresAtMs > Date.now());
    if (!due(credential)) return;
    const failure = this.refreshFailure(source, credential);
    if (failure && Date.now() - failure.at < REFRESH_RETRY_MS) return;
    const ongoing = this.refreshing.get(key);
    if (ongoing) return ongoing;
    let attempted = credential;
    const attempt = (0, import_file_lock.withFileLock)((0, import_node_path.join)(this.directory, `${source}-${id}.refresh.lock`), async () => {
      signal?.throwIfAborted();
      const current = (await this.read(source)).find((item) => sourceSignInId(item) === id);
      if (!current || !due(current)) return;
      attempted = current;
      const renewed = "token" in current ? await (0, import_source_login.refreshQoderSignIn)(current, this.fetchImpl, signal) : await (0, import_source_login.refreshTraeSignIn)(current, this.fetchImpl, signal);
      if (sourceSignInId(renewed) !== id) throw new Error("Account authorization returned a different identity");
      await this.update(source, (entries) => {
        signal?.throwIfAborted();
        return entries.map((item) => sourceSignInId(item) === id && accessToken(item) === accessToken(current) && item.refreshToken === current.refreshToken ? { ...renewed, explicit: true } : item);
      });
      this.failures.delete(key);
    }).catch(() => {
      if (signal?.aborted) return;
      this.failures.set(key, { credential: attempted, at: Date.now() });
    }).finally(() => {
      this.refreshing.delete(key);
    });
    this.refreshing.set(key, attempt);
    return attempt;
  }
  refreshFailure(source, credential) {
    const failure = this.failures.get(`${source}:${sourceSignInId(credential)}`);
    return failure && accessToken(failure.credential) === accessToken(credential) && failure.credential.refreshToken === credential.refreshToken ? failure : void 0;
  }
  preferSaved(source, saved, desktop) {
    const now = Date.now();
    if (saved.expiresAtMs === 0 && desktop.expiresAtMs > now) return false;
    const expired = (item) => item.expiresAtMs > 0 && item.expiresAtMs <= now;
    const renewable = !!saved.refreshToken && !this.refreshFailure(source, saved) && (!saved.refreshExpiresAtMs || saved.refreshExpiresAtMs > now) && (!("token" in saved) || !!saved.machineID);
    if (saved.explicit && (!expired(saved) || renewable)) return true;
    if (expired(saved) !== expired(desktop)) return expired(desktop);
    return saved.expiresAtMs >= desktop.expiresAtMs || !!saved.refreshToken && !desktop.refreshToken && !expired(saved);
  }
  async discover(source, desktop, regions, signal) {
    signal?.throwIfAborted();
    let saved = (await this.read(source)).filter((item) => regions.includes(sourceSignInRegion(item)));
    const localById = new Map(desktop.map((item) => [sourceSignInId(item), item]));
    const updatedDesktop = (item) => {
      const local = localById.get(sourceSignInId(item));
      return local && !this.preferSaved(source, item, local) ? local : item;
    };
    if (saved.some((item) => updatedDesktop(item) !== item)) {
      await this.update(source, (entries) => {
        signal?.throwIfAborted();
        return entries.map((item) => updatedDesktop(item));
      });
      saved = (await this.read(source)).filter((item) => regions.includes(sourceSignInRegion(item)));
    }
    await Promise.all(saved.map((item) => this.renew(source, item, signal)));
    signal?.throwIfAborted();
    const stored = (await this.read(source)).filter((item) => regions.includes(sourceSignInRegion(item)));
    const merged = /* @__PURE__ */ new Map();
    for (const item of desktop) {
      if (regions.includes(sourceSignInRegion(item))) merged.set(sourceSignInId(item), { ...item, local: true });
    }
    for (const item of stored) {
      const id = sourceSignInId(item);
      const local = merged.get(id);
      const preferSaved = !local || this.preferSaved(source, item, local);
      const chosen = preferSaved ? item : local;
      let account = chosen;
      if (local && "token" in chosen && "token" in local) {
        account = { ...chosen, name: chosen.name || local.name, email: chosen.email || local.email };
      } else if (local && !("token" in chosen) && !("token" in local)) {
        account = { ...chosen, accountName: chosen.accountName || local.accountName, email: chosen.email || local.email };
      }
      const { explicit: _explicit, ...row } = account;
      merged.set(id, {
        ...row,
        managed: true,
        local: !!local,
        ...this.refreshFailure(source, chosen) ? { refreshError: true } : {},
        ..."token" in chosen && chosen.refreshToken && !chosen.machineID ? { refreshErrorReason: "missing-machine-id" } : {}
      });
    }
    return [...merged.values()];
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  SourceSignInStore,
  parseSourceSignIns,
  sourceSignInId,
  sourceSignInRegion
});
