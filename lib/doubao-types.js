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
var doubao_types_exports = {};
__export(doubao_types_exports, {
  doubaoModelId: () => doubaoModelId,
  readDoubaoModelCatalog: () => readDoubaoModelCatalog
});
module.exports = __toCommonJS(doubao_types_exports);
function doubaoModelId(key, mode) {
  return mode === "chat" ? key + ":chat" : key;
}
function readDoubaoModelCatalog(value, selection) {
  if (!Array.isArray(value)) return void 0;
  const models = [];
  const renamed = /* @__PURE__ */ new Map();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry;
    const id = typeof row.id === "string" ? row.id : "";
    const name = typeof row.name === "string" ? row.name.trim().replace(/^工作任务·\s*/, "") : "";
    if (row.requestMode !== void 0 && row.requestMode !== "chat" && row.requestMode !== "task") continue;
    if (!/^[A-Za-z0-9][\w.-]{0,199}(?::(?:task|chat))?$/u.test(id) || !name || typeof row.contextWindow !== "number" || !Number.isSafeInteger(row.contextWindow) || row.contextWindow < 1 || typeof row.maxContextWindow !== "number" || !Number.isSafeInteger(row.maxContextWindow) || row.maxContextWindow < row.contextWindow || typeof row.defaultContextKey !== "string") continue;
    const contextLengthOptions = Array.isArray(row.contextLengthOptions) ? row.contextLengthOptions.flatMap((option) => {
      if (!option || typeof option !== "object" || Array.isArray(option)) return [];
      const context = option;
      return typeof context.key === "string" && context.key !== "" && typeof context.tokens === "number" && Number.isSafeInteger(context.tokens) && context.tokens > 0 ? [{ key: context.key, tokens: context.tokens }] : [];
    }) : [];
    const reasoningLevels = Array.isArray(row.reasoningLevels) ? row.reasoningLevels.flatMap((level) => {
      if (!level || typeof level !== "object" || Array.isArray(level)) return [];
      const reasoning = level;
      return typeof reasoning.id === "string" && typeof reasoning.name === "string" && typeof reasoning.level === "number" && Number.isSafeInteger(reasoning.level) && reasoning.level >= 0 ? [{ id: reasoning.id, name: reasoning.name, level: reasoning.level }] : [];
    }) : [];
    const params = row.modelExtraParams && typeof row.modelExtraParams === "object" && !Array.isArray(row.modelExtraParams) ? row.modelExtraParams : {};
    const requestMode = row.requestMode === "chat" ? "chat" : "task";
    const modelId = doubaoModelId(id.split(":")[0], requestMode);
    if (id !== modelId) renamed.set(id, modelId);
    models.push({
      id: modelId,
      name,
      requestMode,
      supportsImages: row.supportsImages === true,
      contextWindow: row.contextWindow,
      maxContextWindow: row.maxContextWindow,
      defaultContextKey: row.defaultContextKey,
      contextLengthOptions,
      modelExtraParams: params,
      reasoningLevels,
      ...row.contextOptionsSource === "page" ? { contextOptionsSource: "page" } : {},
      ...row.pageOnly === true ? { pageOnly: true } : {},
      ...typeof row.defaultReasoningLevel === "string" ? { defaultReasoningLevel: row.defaultReasoningLevel } : {}
    });
  }
  if (selection && renamed.size) {
    if (Array.isArray(selection.enabledModelIds)) {
      selection.enabledModelIds = selection.enabledModelIds.map((key) => renamed.get(key) ?? key);
    }
    if (selection.overrides && typeof selection.overrides === "object") {
      selection.overrides = Object.fromEntries(Object.entries(selection.overrides).map(([key, value2]) => [renamed.get(key) ?? key, value2]));
    }
  }
  return models;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  doubaoModelId,
  readDoubaoModelCatalog
});
