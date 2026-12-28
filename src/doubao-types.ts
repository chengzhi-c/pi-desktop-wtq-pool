export interface DoubaoModelCatalogEntry {
  id: string
  requestMode: 'chat' | 'task'
  name: string
  supportsImages: boolean
  contextWindow: number
  maxContextWindow: number
  defaultContextKey: string
  contextLengthOptions: Array<{ key: string; tokens: number }>
  contextOptionsSource?: 'page'
  pageOnly?: true
  modelExtraParams: Record<string, unknown>
  reasoningLevels: Array<{ id: string; name: string; level: number }>
  defaultReasoningLevel?: string
}

// Older task-only catalogs used the upstream key. A colon cannot occur in that key.
export function doubaoModelId(key: string, mode: 'chat' | 'task'): string {
  return mode === 'chat' ? key + ':chat' : key
}

export function readDoubaoModelCatalog(value: unknown, selection?: Record<string, unknown>): DoubaoModelCatalogEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const models: DoubaoModelCatalogEntry[] = []
  const renamed = new Map<string, string>()
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const row = entry as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id : ''
    const name = typeof row.name === 'string' ? row.name.trim().replace(/^工作任务·\s*/, '') : ''
    if (row.requestMode !== undefined && row.requestMode !== 'chat' && row.requestMode !== 'task') continue
    if (!/^[A-Za-z0-9][\w.-]{0,199}(?::(?:task|chat))?$/u.test(id) || !name
      || typeof row.contextWindow !== 'number' || !Number.isSafeInteger(row.contextWindow) || row.contextWindow < 1
      || typeof row.maxContextWindow !== 'number' || !Number.isSafeInteger(row.maxContextWindow) || row.maxContextWindow < row.contextWindow
      || typeof row.defaultContextKey !== 'string') continue
    const contextLengthOptions = Array.isArray(row.contextLengthOptions)
      ? row.contextLengthOptions.flatMap(option => {
        if (!option || typeof option !== 'object' || Array.isArray(option)) return []
        const context = option as Record<string, unknown>
        return typeof context.key === 'string' && context.key !== ''
          && typeof context.tokens === 'number' && Number.isSafeInteger(context.tokens) && context.tokens > 0
          ? [{ key: context.key, tokens: context.tokens }] : []
      }) : []
    const reasoningLevels = Array.isArray(row.reasoningLevels)
      ? row.reasoningLevels.flatMap(level => {
        if (!level || typeof level !== 'object' || Array.isArray(level)) return []
        const reasoning = level as Record<string, unknown>
        return typeof reasoning.id === 'string' && typeof reasoning.name === 'string'
          && typeof reasoning.level === 'number' && Number.isSafeInteger(reasoning.level) && reasoning.level >= 0
          ? [{ id: reasoning.id, name: reasoning.name, level: reasoning.level }] : []
      }) : []
    const params = row.modelExtraParams && typeof row.modelExtraParams === 'object' && !Array.isArray(row.modelExtraParams)
      ? row.modelExtraParams as Record<string, unknown> : {}
    const requestMode = row.requestMode === 'chat' ? 'chat' : 'task'
    const modelId = doubaoModelId(id.split(':')[0], requestMode)
    if (id !== modelId) renamed.set(id, modelId)
    models.push({
      id: modelId, name, requestMode, supportsImages: row.supportsImages === true, contextWindow: row.contextWindow, maxContextWindow: row.maxContextWindow,
      defaultContextKey: row.defaultContextKey, contextLengthOptions, modelExtraParams: params, reasoningLevels,
      ...(row.contextOptionsSource === 'page' ? { contextOptionsSource: 'page' } : {}),
      ...(row.pageOnly === true ? { pageOnly: true } : {}),
      ...(typeof row.defaultReasoningLevel === 'string' ? { defaultReasoningLevel: row.defaultReasoningLevel } : {}),
    })
  }
  if (selection && renamed.size) {
    if (Array.isArray(selection.enabledModelIds)) {
      selection.enabledModelIds = selection.enabledModelIds.map(key => renamed.get(key) ?? key)
    }
    if (selection.overrides && typeof selection.overrides === 'object') {
      selection.overrides = Object.fromEntries(Object.entries(selection.overrides).map(([key, value]) => [renamed.get(key) ?? key, value]))
    }
  }
  return models
}
