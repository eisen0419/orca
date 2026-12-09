import { useSyncExternalStore } from 'react'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { OrchestrationAgentReference } from '../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import {
  CROSS_HOST_DELEGATE_AGENT_IDS,
  type CrossHostDelegateAgentId,
  type CrossHostDelegateCatalogAgent,
  type CrossHostDelegateCatalogModel,
  type CrossHostDelegateEffortChoice
} from '../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'

export type CrossHostModelPickerCategory = 'favorites' | CrossHostDelegateAgentId

export type CrossHostModelPickerPreferences = {
  favorites: readonly string[]
  effortByModelKey: Readonly<Record<string, string>>
  selectedCategory: CrossHostModelPickerCategory
  favoritesSeeded: boolean
}

const STORAGE_KEY = 'orca:cross-host-model-picker-prefs:v1'

const DEFAULT_PREFERENCES: CrossHostModelPickerPreferences = {
  favorites: [],
  effortByModelKey: {},
  selectedCategory: 'favorites',
  favoritesSeeded: false
}

const PREFERRED_FAVORITE_SEEDS: readonly string[] = [
  'codex:gpt-6.2-sol',
  'codex:gpt-6.2-astra',
  'antigravity:gemini-4-neon',
  'antigravity:gemini-4-carbon',
  'pi:lan-qwen/qwen3.8-flash-next-iq3_s',
  'pi:colab-ripple//content/ripple-nvfp4',
  'grok:grok-4.7',
  'gemini:gemini-3.1-pro-preview'
]

let cachedPrefs: CrossHostModelPickerPreferences | null = null
const listeners = new Set<() => void>()

export function toCrossHostModelKey(agent: CrossHostDelegateAgentId, modelId: string): string {
  return `${agent}:${modelId}`
}

function isPickerCategory(value: unknown): value is CrossHostModelPickerCategory {
  if (value === 'favorites') {
    return true
  }
  return (
    typeof value === 'string' && CROSS_HOST_DELEGATE_AGENT_IDS.some((agentId) => agentId === value)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getBrowserStorage(): Storage | null {
  try {
    return globalThis.window?.localStorage ?? null
  } catch {
    return null
  }
}

function loadPreferencesFromStorage(): CrossHostModelPickerPreferences {
  const storage = getBrowserStorage()
  if (!storage) {
    return DEFAULT_PREFERENCES
  }
  try {
    const raw = storage.getItem(STORAGE_KEY)
    if (!raw) {
      return DEFAULT_PREFERENCES
    }
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) {
      return DEFAULT_PREFERENCES
    }
    const favorites = Array.isArray(parsed.favorites)
      ? parsed.favorites.filter(
          (item): item is string => typeof item === 'string' && item.length > 0
        )
      : []
    const effortByModelKey = isRecord(parsed.effortByModelKey)
      ? Object.fromEntries(
          Object.entries(parsed.effortByModelKey).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        )
      : {}
    const selectedCategory = isPickerCategory(parsed.selectedCategory)
      ? parsed.selectedCategory
      : 'favorites'
    return {
      favorites,
      effortByModelKey,
      selectedCategory,
      favoritesSeeded: parsed.favoritesSeeded === true || favorites.length > 0
    }
  } catch {
    return DEFAULT_PREFERENCES
  }
}

function writePreferences(next: CrossHostModelPickerPreferences): void {
  cachedPrefs = next
  const storage = getBrowserStorage()
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage quota errors in sandboxed contexts.
    }
  }
  for (const listener of listeners) {
    listener()
  }
}

export function getCrossHostModelPickerPreferences(): CrossHostModelPickerPreferences {
  if (!cachedPrefs) {
    cachedPrefs = loadPreferencesFromStorage()
  }
  return cachedPrefs
}

export function resetCrossHostModelPickerPreferencesForTests(): void {
  cachedPrefs = DEFAULT_PREFERENCES
  const storage = getBrowserStorage()
  if (storage) {
    try {
      storage.removeItem(STORAGE_KEY)
    } catch {
      // Ignore storage errors in non-DOM test environments.
    }
  }
  for (const listener of listeners) {
    listener()
  }
}

function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useCrossHostModelPickerPreferences(): CrossHostModelPickerPreferences {
  return useSyncExternalStore(
    subscribePreferences,
    getCrossHostModelPickerPreferences,
    () => DEFAULT_PREFERENCES
  )
}

export function ensureCrossHostFavoriteSeeds(
  agents: readonly CrossHostDelegateCatalogAgent[]
): void {
  const current = getCrossHostModelPickerPreferences()
  if (current.favoritesSeeded || agents.length === 0) {
    return
  }
  const availableKeys = new Set<string>()
  for (const group of agents) {
    for (const model of group.models) {
      availableKeys.add(toCrossHostModelKey(group.agent, model.id))
    }
  }
  if (availableKeys.size === 0) {
    return
  }
  const seeded = PREFERRED_FAVORITE_SEEDS.filter((key) => availableKeys.has(key))
  if (seeded.length < 4) {
    for (const group of agents) {
      const def = group.models.find((m) => m.isDefault) ?? group.models[0]
      if (def) {
        const key = toCrossHostModelKey(group.agent, def.id)
        if (!seeded.includes(key)) {
          seeded.push(key)
        }
      }
    }
  }
  writePreferences({
    ...current,
    favorites: seeded.slice(0, 8),
    favoritesSeeded: true
  })
}

export function toggleCrossHostModelFavorite(
  agent: CrossHostDelegateAgentId,
  modelId: string
): boolean {
  const current = getCrossHostModelPickerPreferences()
  const key = toCrossHostModelKey(agent, modelId)
  const exists = current.favorites.includes(key)
  const favorites = exists
    ? current.favorites.filter((item) => item !== key)
    : [...current.favorites, key]
  writePreferences({
    ...current,
    favorites,
    favoritesSeeded: true
  })
  return !exists
}

export function setCrossHostModelEffort(
  agent: CrossHostDelegateAgentId,
  modelId: string,
  effortId: string
): void {
  const current = getCrossHostModelPickerPreferences()
  const key = toCrossHostModelKey(agent, modelId)
  if (current.effortByModelKey[key] === effortId) {
    return
  }
  writePreferences({
    ...current,
    effortByModelKey: {
      ...current.effortByModelKey,
      [key]: effortId
    }
  })
}

export function setCrossHostPickerCategory(category: CrossHostModelPickerCategory): void {
  const current = getCrossHostModelPickerPreferences()
  if (current.selectedCategory === category) {
    return
  }
  writePreferences({
    ...current,
    selectedCategory: category
  })
}

const FALLBACK_EFFORT_CHOICES: readonly CrossHostDelegateEffortChoice[] = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' }
]

export function resolveModelEffortChoices(
  model: CrossHostDelegateCatalogModel
): readonly CrossHostDelegateEffortChoice[] {
  return model.efforts && model.efforts.length > 0 ? model.efforts : FALLBACK_EFFORT_CHOICES
}

export function resolveSelectedEffortForModel(
  agent: CrossHostDelegateAgentId,
  model: CrossHostDelegateCatalogModel,
  prefs: CrossHostModelPickerPreferences = getCrossHostModelPickerPreferences()
): CrossHostDelegateEffortChoice {
  const choices = resolveModelEffortChoices(model)
  const savedId = prefs.effortByModelKey[toCrossHostModelKey(agent, model.id)]
  if (savedId) {
    const matchedSaved = choices.find((c) => c.id === savedId)
    if (matchedSaved) {
      return matchedSaved
    }
  }
  if (model.defaultEffort) {
    const matchedDefault = choices.find((c) => c.id === model.defaultEffort)
    if (matchedDefault) {
      return matchedDefault
    }
  }
  return choices[0]!
}

export function buildCrossHostDelegateModelReference(input: {
  agentGroup: Pick<CrossHostDelegateCatalogAgent, 'agent' | 'label'>
  model: CrossHostDelegateCatalogModel
  effortId?: string
  prefs?: CrossHostModelPickerPreferences
}): {
  reference: OrchestrationAgentReference
  effortChoice: CrossHostDelegateEffortChoice
} {
  const choices = resolveModelEffortChoices(input.model)
  const effortChoice =
    (input.effortId ? choices.find((c) => c.id === input.effortId) : undefined) ??
    resolveSelectedEffortForModel(input.agentGroup.agent, input.model, input.prefs)
  const effectiveModelId = effortChoice.modelIdOverride ?? input.model.id
  const omitEffortInAddress = effortChoice.id === 'auto' || effortChoice.id === 'off'
  const effortSuffix = omitEffortInAddress ? '' : `#${effortChoice.id}`
  const cleanModelLabel = input.model.label
    .replace(/\s*\((?:None|Minimal|Low|Medium|High|XHigh|Extra High|Max|Ultra)\)\s*$/i, '')
    .trim()
  const effortBadge = omitEffortInAddress ? '' : ` (${effortChoice.label})`
  return {
    effortChoice,
    reference: {
      label: `${input.agentGroup.label} · ${cleanModelLabel || input.model.label}${effortBadge}`,
      address: `delegate:${input.agentGroup.agent}/${effectiveModelId}${effortSuffix}@client`,
      hostKey: LOCAL_EXECUTION_HOST_ID,
      agentType: input.agentGroup.agent
    }
  }
}
