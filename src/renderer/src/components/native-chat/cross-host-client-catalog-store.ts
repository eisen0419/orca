import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { OrchestrationAgentReference } from '../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import type {
  CrossHostDelegateCatalogAgent,
  CrossHostDelegateCatalogResult
} from '../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import { ensureCrossHostFavoriteSeeds } from './cross-host-model-picker-preferences'

const CROSS_HOST_DYNAMIC_PICK_PREFIX = 'cross-host-pick:'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function encodeCrossHostPickValue(reference: OrchestrationAgentReference): string {
  return `${CROSS_HOST_DYNAMIC_PICK_PREFIX}${JSON.stringify(reference)}`
}

export function decodeCrossHostPickValue(value: string): OrchestrationAgentReference | null {
  if (!value.startsWith(CROSS_HOST_DYNAMIC_PICK_PREFIX)) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(value.slice(CROSS_HOST_DYNAMIC_PICK_PREFIX.length))
    if (
      !isRecord(parsed) ||
      typeof parsed.label !== 'string' ||
      typeof parsed.address !== 'string' ||
      typeof parsed.hostKey !== 'string'
    ) {
      return null
    }
    return {
      label: parsed.label,
      address: parsed.address,
      hostKey: parsed.hostKey,
      ...(typeof parsed.agentType === 'string' ? { agentType: parsed.agentType } : {})
    }
  } catch {
    return null
  }
}

const CODEX_FALLBACK_EFFORTS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra High' },
  { id: 'max', label: 'Max' },
  { id: 'ultra', label: 'Ultra' }
] as const

const ANTIGRAVITY_FALLBACK_EFFORTS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra High' }
] as const

export const DEFAULT_FALLBACK_CLIENT_AGENTS: readonly CrossHostDelegateCatalogAgent[] = [
  {
    agent: 'codex',
    label: 'Codex',
    models: [
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        shortLabel: '6.2 Sol',
        isDefault: true,
        defaultEffort: 'low',
        efforts: [...CODEX_FALLBACK_EFFORTS]
      },
      {
        id: 'gpt-6.2-astra',
        label: 'GPT-6.2-Astra',
        shortLabel: '6.2 Astra',
        defaultEffort: 'low',
        efforts: [...CODEX_FALLBACK_EFFORTS]
      }
    ]
  },
  {
    agent: 'antigravity',
    label: 'Antigravity',
    models: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        shortLabel: '4 Neon',
        isDefault: true,
        defaultEffort: 'high',
        efforts: [...ANTIGRAVITY_FALLBACK_EFFORTS]
      },
      {
        id: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        shortLabel: '4 Carbon',
        defaultEffort: 'high',
        efforts: [...ANTIGRAVITY_FALLBACK_EFFORTS]
      }
    ]
  }
]

let cachedClientCatalog: CrossHostDelegateCatalogResult | null = null
let catalogFetchInflight: Promise<void> | null = null
let lastCatalogFetchAt = 0
const CATALOG_REFRESH_INTERVAL_MS = 60_000
const catalogListeners = new Set<() => void>()

export function resetCrossHostClientCatalogCacheForTests(): void {
  cachedClientCatalog = null
  catalogFetchInflight = null
  lastCatalogFetchAt = 0
  for (const listener of catalogListeners) {
    listener()
  }
}

export function subscribeCrossHostClientCatalog(listener: () => void): () => void {
  catalogListeners.add(listener)
  return () => {
    catalogListeners.delete(listener)
  }
}

export function getCrossHostClientCatalogSnapshot(): CrossHostDelegateCatalogResult | null {
  return cachedClientCatalog
}

export function ensureCrossHostClientCatalogLoaded(): void {
  if (
    catalogFetchInflight ||
    (cachedClientCatalog && Date.now() - lastCatalogFetchAt < CATALOG_REFRESH_INTERVAL_MS)
  ) {
    return
  }
  const runtimeApi = globalThis.window?.api?.runtime
  if (!runtimeApi?.call) {
    return
  }
  catalogFetchInflight = runtimeApi
    .call({ method: 'crossHostDelegate.catalog', params: {} })
    .then((response) => {
      if (response.ok && response.result) {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostDelegate.catalog returns CrossHostDelegateCatalogResult.
        cachedClientCatalog = response.result as CrossHostDelegateCatalogResult
        lastCatalogFetchAt = Date.now()
        ensureCrossHostFavoriteSeeds(cachedClientCatalog.agents)
        for (const listener of catalogListeners) {
          listener()
        }
      }
    })
    .catch(() => undefined)
    .finally(() => {
      catalogFetchInflight = null
    })
}

export function useCrossHostClientDelegateCatalog(): {
  machineName: string
  agents: readonly CrossHostDelegateCatalogAgent[]
  loaded: boolean
} {
  const clientCatalog = useSyncExternalStore(
    subscribeCrossHostClientCatalog,
    getCrossHostClientCatalogSnapshot,
    () => null
  )
  useEffect(() => {
    ensureCrossHostClientCatalogLoaded()
  }, [])
  return useMemo(() => {
    const agents =
      clientCatalog && clientCatalog.agents.length > 0
        ? clientCatalog.agents
        : DEFAULT_FALLBACK_CLIENT_AGENTS
    return {
      machineName: clientCatalog?.machineName?.trim() || 'Client Mac',
      agents,
      loaded: clientCatalog !== null
    }
  }, [clientCatalog])
}
