import type { CrossHostDelegateCatalogModel } from '../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import {
  buildStandardEffortChoices,
  formatShortModelLabel,
  isForbiddenClaudeProxyModel
} from './cross-host-delegate-catalog-parsers'

type PiModelsConfigFile = {
  providers?: Readonly<
    Record<
      string,
      {
        name?: string
        models?: readonly {
          id?: string
          name?: string
          reasoning?: boolean
          thinkingLevelMap?: Readonly<Record<string, string | null>>
        }[]
      }
    >
  >
}

type PiSettingsConfigFile = {
  defaultProvider?: string
  defaultModel?: string
  defaultThinkingLevel?: string
}

const PI_ORDERED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function parsePiModelsConfig(
  modelsJsonText: string,
  settingsJsonText = ''
): CrossHostDelegateCatalogModel[] {
  if (!modelsJsonText.trim()) {
    return []
  }
  let parsedModels: PiModelsConfigFile
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fields are optional and guarded below.
    parsedModels = JSON.parse(modelsJsonText) as PiModelsConfigFile
  } catch {
    return []
  }
  let settings: PiSettingsConfigFile = {}
  if (settingsJsonText.trim()) {
    try {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fields are optional and guarded below.
      settings = JSON.parse(settingsJsonText) as PiSettingsConfigFile
    } catch {
      settings = {}
    }
  }
  const preferredFullId =
    settings.defaultProvider && settings.defaultModel
      ? `${settings.defaultProvider.trim()}/${settings.defaultModel.trim()}`
      : null
  const preferredThinking = settings.defaultThinkingLevel?.trim().toLowerCase() || 'high'

  const models: CrossHostDelegateCatalogModel[] = []
  for (const [providerKey, provider] of Object.entries(parsedModels.providers ?? {})) {
    const cleanProvider = providerKey.trim()
    if (!cleanProvider || isForbiddenClaudeProxyModel(cleanProvider)) {
      continue
    }
    for (const entry of provider.models ?? []) {
      const rawModelId = (entry.id ?? '').trim()
      if (!rawModelId) {
        continue
      }
      const fullId = `${cleanProvider}/${rawModelId}`
      const rawName = (entry.name ?? rawModelId).trim()
      if (isForbiddenClaudeProxyModel(fullId) || isForbiddenClaudeProxyModel(rawName)) {
        continue
      }
      let levels: string[] = []
      if (entry.thinkingLevelMap && typeof entry.thinkingLevelMap === 'object') {
        levels = PI_ORDERED_THINKING_LEVELS.filter(
          (lvl) =>
            entry.thinkingLevelMap?.[lvl] !== null && entry.thinkingLevelMap?.[lvl] !== undefined
        )
      } else if (entry.reasoning) {
        levels = ['low', 'medium', 'high']
      }
      const efforts =
        levels.length > 0 ? buildStandardEffortChoices(levels) : buildStandardEffortChoices(['off'])
      const defaultEffort = levels.includes(preferredThinking)
        ? preferredThinking
        : (levels.at(-1) ?? efforts[0]?.id ?? 'off')
      models.push({
        id: fullId,
        label: rawName,
        shortLabel: formatShortModelLabel(rawName),
        subProvider: cleanProvider,
        defaultEffort,
        efforts,
        ...(preferredFullId === fullId ? { isDefault: true } : {})
      })
    }
  }
  if (models.length > 0 && !models.some((item) => item.isDefault)) {
    models[0] = { ...models[0]!, isDefault: true }
  }
  return models.slice(0, 24)
}
