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
var doubao_image_input_exports = {};
__export(doubao_image_input_exports, {
  ImageInputError: () => ImageInputError,
  MAX_INPUT_IMAGES: () => MAX_INPUT_IMAGES,
  MAX_INPUT_IMAGE_BYTES: () => MAX_INPUT_IMAGE_BYTES,
  dataUriImage: () => dataUriImage,
  signImageUpload: () => signImageUpload,
  uploadWorkImages: () => uploadWorkImages,
  validateWorkImages: () => validateWorkImages
});
module.exports = __toCommonJS(doubao_image_input_exports);
var import_node_crypto = require("node:crypto");
var import_node_zlib = require("node:zlib");
var import_doubao_login = require("./doubao-login");
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_INPUT_IMAGES = 10;
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp", "image/avif": "avif", "image/heic": "heic" };
class ImageInputError extends Error {
  constructor(message, code = "IMAGE_UPLOAD_FAILED", status = 502) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = "ImageInputError";
  }
}
function validateWorkImages(images) {
  if (images.length > MAX_INPUT_IMAGES) throw new ImageInputError("\u5355\u8F6E\u6700\u591A\u652F\u6301 " + MAX_INPUT_IMAGES + " \u5F20\u56FE\u7247\u3002", "INVALID_IMAGE", 400);
  for (const image of images) {
    if (typeof image.mediaType !== "string" || !Object.hasOwn(EXTENSIONS, image.mediaType.toLowerCase()) || !(image.data instanceof Uint8Array) || !image.data.byteLength || image.data.byteLength > MAX_INPUT_IMAGE_BYTES) {
      throw new ImageInputError("\u56FE\u7247\u683C\u5F0F\u65E0\u6548\u6216\u8D85\u8FC7 20 MiB\uFF0C\u8BF7\u4F7F\u7528 PNG\u3001JPEG\u3001WebP\u3001GIF\u3001BMP\u3001AVIF \u6216 HEIC \u56FE\u7247\u3002", "INVALID_IMAGE", 400);
    }
  }
}
const sha256 = (data) => (0, import_node_crypto.createHash)("sha256").update(data).digest("hex");
const hmac = (key, data) => (0, import_node_crypto.createHmac)("sha256", key).update(data).digest();
const encode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase());
function signImageUpload(url, method, auth, body = "", now = /* @__PURE__ */ new Date()) {
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const headers = { "x-amz-date": date, "x-amz-security-token": auth.sessionToken };
  if (body) headers["x-amz-content-sha256"] = sha256(body);
  const names = Object.keys(headers).sort();
  const query = [...url.searchParams].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map((pair) => encode(pair[0]) + "=" + encode(pair[1])).join("&");
  const canonical = [method, url.pathname, query, names.map((name) => name + ":" + headers[name]).join("\n") + "\n", names.join(";"), sha256(body)].join("\n");
  const scope = date.slice(0, 8) + "/cn-north-1/imagex/aws4_request";
  const key = hmac(hmac(hmac(hmac("AWS4" + auth.secretKey, date.slice(0, 8)), "cn-north-1"), "imagex"), "aws4_request");
  const signature = (0, import_node_crypto.createHmac)("sha256", key).update("AWS4-HMAC-SHA256\n" + date + "\n" + scope + "\n" + sha256(canonical)).digest("hex");
  headers.authorization = "AWS4-HMAC-SHA256 Credential=" + auth.accessKey + "/" + scope + ", SignedHeaders=" + names.join(";") + ", Signature=" + signature;
  if (body) headers["content-type"] = "application/json";
  return headers;
}
function uploadHost(value) {
  if (typeof value !== "string" || !value.trim()) throw new ImageInputError("\u8C46\u5305\u672A\u8FD4\u56DE\u6709\u6548\u7684\u56FE\u7247\u4E0A\u4F20\u5730\u5740\u3002");
  let url;
  try {
    url = new URL(value.includes("://") ? value : "https://" + value);
  } catch {
    throw new ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u5730\u5740\u65E0\u6548\u3002");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" || !/(?:^|\.)(?:byteimg\.com|bytedance\.com|bytedancevod\.com|bytecdn\.cn|volces\.com|doubao\.com)$/.test(url.hostname)) throw new ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u5730\u5740\u65E0\u6548\u3002");
  return url.origin;
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : void 0;
}
function string(value) {
  return typeof value === "string" ? value : "";
}
async function responseText(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  const chunks = [];
  let size = 0;
  try {
    for (; ; ) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 1048576) throw new ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u54CD\u5E94\u8FC7\u5927\u3002");
      chunks.push(decoder.decode(part.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}
async function uploadJson(url, init, options) {
  options.signal.throwIfAborted();
  options.assertCurrent();
  const response = await options.fetch(url, { ...init, redirect: "error", signal: options.signal });
  try {
    options.assertCurrent();
  } catch (error) {
    void response.body?.cancel().catch(() => {
    });
    throw error;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {
    });
    throw new ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u5931\u8D25\uFF08HTTP " + response.status + "\uFF09\u3002", "IMAGE_UPLOAD_FAILED", response.status === 429 ? 429 : response.status >= 500 ? 502 : 400);
  }
  let payload;
  try {
    payload = record(JSON.parse(await responseText(response, options.signal)));
  } catch {
    throw new ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u54CD\u5E94\u65E0\u6548\u3002");
  }
  options.assertCurrent();
  if (!payload || record(payload.ResponseMetadata)?.Error) throw new ImageInputError("\u8C46\u5305\u672A\u786E\u8BA4\u56FE\u7247\u4E0A\u4F20\u6210\u529F\u3002");
  return payload;
}
function imageDimension(value) {
  const parsed = number(value);
  return parsed !== void 0 && parsed > 0 && Number.isSafeInteger(parsed) ? parsed : void 0;
}
async function uploadWorkImages(images, options) {
  validateWorkImages(images);
  if (!images.length) return [];
  const prepared = record(record(await options.prepare())?.data);
  const token = record(prepared?.upload_auth_token);
  const auth = { accessKey: string(token?.access_key), secretKey: string(token?.secret_key), sessionToken: string(token?.session_token), serviceId: string(prepared?.service_id) };
  if (!auth.accessKey || !auth.secretKey || !auth.sessionToken || !auth.serviceId) throw new ImageInputError("\u8C46\u5305\u672A\u8FD4\u56DE\u6709\u6548\u7684\u56FE\u7247\u4E0A\u4F20\u51ED\u636E\u3002");
  const uploaded = [];
  for (const image of images) {
    const extension = EXTENSIONS[image.mediaType.toLowerCase()];
    const name = (image.name?.split(/[\\/]/).at(-1) || "image-" + (uploaded.length + 1)).replace(/[\r\n\0]/g, "").slice(0, 200);
    const filename = name.toLowerCase().endsWith("." + extension) ? name : name + "." + extension;
    const apply = new URL(import_doubao_login.DOUBAO_ORIGIN + "/top/v1");
    apply.search = new URLSearchParams({ Action: "ApplyImageUpload", Version: "2018-08-01", ServiceId: auth.serviceId, NeedFallback: "true", FileSize: String(image.data.byteLength), FileExtension: "." + extension, s: (0, import_node_crypto.randomUUID)().replaceAll("-", "") }).toString();
    const applied = await uploadJson(apply, { method: "GET", headers: signImageUpload(apply, "GET", auth) }, options);
    const address = record(record(applied.Result)?.UploadAddress);
    const store = record(Array.isArray(address?.StoreInfos) ? address.StoreInfos[0] : void 0);
    const key = string(store?.StoreUri), authorization = string(store?.Auth), sessionKey = string(address?.SessionKey);
    const host = uploadHost(Array.isArray(address?.UploadHosts) ? address.UploadHosts[0] : void 0);
    if (!key || !authorization || !sessionKey || !/^[\w./-]{1,2048}$/.test(key) || key.split("/").some((part) => part === "." || part === "..")) throw new ImageInputError("\u8C46\u5305\u56FE\u7247\u4E0A\u4F20\u53C2\u6570\u65E0\u6548\u3002");
    const headers = { authorization, "content-type": "application/octet-stream", "content-crc32": (0, import_node_zlib.crc32)(image.data).toString(16).padStart(8, "0") };
    if (options.storageUserId) headers["x-storage-u"] = options.storageUserId;
    const binary = await uploadJson(host + "/upload/v1/" + key, { method: "POST", headers, body: Buffer.from(image.data) }, options);
    if (number(binary.code) !== 2e3) throw new ImageInputError("\u8C46\u5305\u672A\u786E\u8BA4\u56FE\u7247\u6570\u636E\u4E0A\u4F20\u6210\u529F\u3002");
    const commit = new URL(import_doubao_login.DOUBAO_ORIGIN + "/top/v1");
    commit.search = new URLSearchParams({ Action: "CommitImageUpload", Version: "2018-08-01", ServiceId: auth.serviceId }).toString();
    const body = JSON.stringify({ SessionKey: sessionKey, SuccessOids: [key] });
    const committed = await uploadJson(commit, { method: "POST", headers: signImageUpload(commit, "POST", auth, body), body }, options);
    const result = record(committed.Result);
    const entry = record(Array.isArray(result?.Results) ? result.Results[0] : void 0);
    const plugin = record(Array.isArray(result?.PluginResult) ? result.PluginResult[0] : void 0);
    const uri = string(plugin?.ImageUri).trim() || string(entry?.ImageUri).trim() || string(entry?.Uri).trim();
    const status = entry?.UriStatus;
    if (!uri || status !== void 0 && status !== 2e3 && status !== "2000") throw new ImageInputError("\u8C46\u5305\u672A\u786E\u8BA4\u56FE\u7247\u63D0\u4EA4\u6210\u529F\u3002");
    const width = imageDimension(plugin?.ImageWidth) ?? imageDimension(image.width);
    const height = imageDimension(plugin?.ImageHeight) ?? imageDimension(image.height);
    uploaded.push({ key: uri, name: filename, size: image.data.byteLength, ...width ? { width } : {}, ...height ? { height } : {} });
  }
  return uploaded;
}
function dataUriImage(value) {
  if (typeof value !== "string") return void 0;
  const match = /^data:(image\/(?:png|jpeg|webp|gif|bmp|avif|heic));base64,([A-Za-z0-9+/=\s]+)$/i.exec(value.trim());
  if (!match) return void 0;
  const data = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  return data.byteLength ? { data, mediaType: match[1].toLowerCase() } : void 0;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ImageInputError,
  MAX_INPUT_IMAGES,
  MAX_INPUT_IMAGE_BYTES,
  dataUriImage,
  signImageUpload,
  uploadWorkImages,
  validateWorkImages
});
