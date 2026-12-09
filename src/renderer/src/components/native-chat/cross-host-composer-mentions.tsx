import React, { useEffect, useMemo, useSyncExternalStore } from 'react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { OrchestrationAgentReference } from '../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import type {
  CrossHostDelegateCatalogAgent,
  CrossHostDelegateCatalogResult
} from '../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import type { NativeChatRoomMention } from './composer/native-chat-composer-types'

export type CrossHostComposerAgentEntry = {
  value: string
  mention: NativeChatRoomMention
  reference: OrchestrationAgentReference
}

export type CrossHostEnvironmentSummary = {
  id: string
  name: string
  alwaysOn?: boolean
}

export type CrossHostMentionBuildOptions = {
  activeRuntimeEnvironmentId?: string | null
  clientCatalog?: Pick<CrossHostDelegateCatalogResult, 'machineName' | 'agents'> | null
}

const DEFAULT_FALLBACK_CLIENT_AGENTS: readonly CrossHostDelegateCatalogAgent[] = [
  {
    agent: 'codex',
    label: 'Codex',
    models: []
  },
  {
    agent: 'antigravity',
    label: 'Antigravity',
    models: []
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

function subscribeClientCatalog(listener: () => void): () => void {
  catalogListeners.add(listener)
  return () => {
    catalogListeners.delete(listener)
  }
}

function getClientCatalogSnapshot(): CrossHostDelegateCatalogResult | null {
  return cachedClientCatalog
}

function ensureClientCatalogLoaded(): void {
  if (
    catalogFetchInflight ||
    (cachedClientCatalog && Date.now() - lastCatalogFetchAt < CATALOG_REFRESH_INTERVAL_MS)
  ) {
    return
  }
  const runtimeApi = typeof window !== 'undefined' ? window.api?.runtime : undefined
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

function sanitizeHostToken(name: string, fallbackId: string): string {
  const cleaned = name.trim().replace(/[^a-zA-Z0-9._-]+/g, '-')
  return cleaned.replace(/^-+|-+$/g, '') || fallbackId
}

function makeEntry(input: {
  agent: TerminalAgent
  name: string
  address: string
  hostKey: string
  detail: string
  note?: string
  hostBadge?: string
}): CrossHostComposerAgentEntry {
  const value = `cross-host-agent:${input.address}`
  return {
    value,
    mention: {
      name: input.name,
      key: value,
      recentKey: value,
      icon: React.createElement(AgentIcon, {
        agent: input.agent,
        size: 14,
        className: 'shrink-0'
      }),
      detail: input.detail,
      ...(input.note ? { note: input.note } : {}),
      ...(input.hostBadge
        ? {
            host: React.createElement(
              'span',
              {
                className:
                  'inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground'
              },
              input.hostBadge
            )
          }
        : {})
    },
    reference: {
      label: input.name,
      address: input.address,
      hostKey: input.hostKey,
      agentType: input.agent
    }
  }
}

function buildClientDelegateEntries(
  catalog: Pick<CrossHostDelegateCatalogResult, 'machineName' | 'agents'> | null | undefined,
  isRemoteCoordinatorSession: boolean
): CrossHostComposerAgentEntry[] {
  const machineLabel = catalog?.machineName?.trim() || 'Client Mac'
  const agents =
    catalog && catalog.agents.length > 0 ? catalog.agents : DEFAULT_FALLBACK_CLIENT_AGENTS
  const entries: CrossHostComposerAgentEntry[] = []

  for (const agentGroup of agents) {
    const defaultModel = agentGroup.models.find((m) => m.isDefault) ?? agentGroup.models[0]
    const defaultEffortSuffix = defaultModel?.defaultEffort ? `#${defaultModel.defaultEffort}` : ''

    if (isRemoteCoordinatorSession) {
      // Top-level quick entry for the agent using its default model on the client machine.
      const quickAddress = defaultModel
        ? `delegate:${agentGroup.agent}/${defaultModel.id}${defaultEffortSuffix}@client`
        : `delegate:${agentGroup.agent}@client`
      entries.push(
        makeEntry({
          agent: agentGroup.agent,
          name: defaultModel
            ? `${agentGroup.label} · ${defaultModel.label}`
            : `${agentGroup.label} · ${machineLabel}`,
          address: quickAddress,
          hostKey: LOCAL_EXECUTION_HOST_ID,
          detail: `Run ${agentGroup.label}${defaultModel ? ` (${defaultModel.id})` : ''} on ${machineLabel}`,
          note: defaultModel ? '默认模型 · 免弹窗直答' : '免弹窗直答',
          hostBadge: machineLabel
        })
      )

      // Concrete selectable model rows (T3 Code style @GPT-6.2-Sol, @Gemini 4 Neon, etc.).
      for (const model of agentGroup.models) {
        if (defaultModel && model.id === defaultModel.id) {
          continue
        }
        const effortSuffix = model.defaultEffort ? `#${model.defaultEffort}` : ''
        entries.push(
          makeEntry({
            agent: agentGroup.agent,
            name: `${agentGroup.label} · ${model.label}`,
            address: `delegate:${agentGroup.agent}/${model.id}${effortSuffix}@client`,
            hostKey: LOCAL_EXECUTION_HOST_ID,
            detail: `Run ${agentGroup.label} (${model.id}) on ${machineLabel}`,
            note: model.description ?? '免弹窗直答',
            hostBadge: machineLabel
          })
        )
      }
    } else {
      entries.push(
        makeEntry({
          agent: agentGroup.agent,
          name: `${agentGroup.agent} · local`,
          address: `spawn:${agentGroup.agent}@local`,
          hostKey: LOCAL_EXECUTION_HOST_ID,
          detail: `${agentGroup.label} local worker on ${machineLabel}`,
          hostBadge: machineLabel
        })
      )
      for (const model of agentGroup.models.slice(0, 4)) {
        const effortSuffix = model.defaultEffort ? `#${model.defaultEffort}` : ''
        entries.push(
          makeEntry({
            agent: agentGroup.agent,
            name: `${agentGroup.label} · ${model.label}`,
            address: `delegate:${agentGroup.agent}/${model.id}${effortSuffix}@client`,
            hostKey: LOCAL_EXECUTION_HOST_ID,
            detail: `One-step ${agentGroup.label} (${model.id}) ask on ${machineLabel}`,
            hostBadge: machineLabel
          })
        )
      }
    }
  }

  return entries
}

export function buildCrossHostComposerAgentMentions(
  environments: readonly CrossHostEnvironmentSummary[],
  options?: CrossHostMentionBuildOptions
): CrossHostComposerAgentEntry[] {
  const isRemoteSession = Boolean(options?.activeRuntimeEnvironmentId)
  if (environments.length === 0 && !isRemoteSession) {
    return []
  }

  const ordered = [...environments].sort((left, right) => {
    if (Boolean(left.alwaysOn) !== Boolean(right.alwaysOn)) {
      return left.alwaysOn ? -1 : 1
    }
    return left.name.localeCompare(right.name)
  })

  const remoteEntries: CrossHostComposerAgentEntry[] = []
  for (const env of ordered) {
    // Inside a remote Claude coordinator tab on `env`, never offer spawning workers back on `env` itself.
    if (isRemoteSession && env.id === options?.activeRuntimeEnvironmentId) {
      continue
    }
    const selector = sanitizeHostToken(env.name, env.id)
    const runtimeHostKey = toRuntimeExecutionHostId(env.id)
    remoteEntries.push(
      makeEntry({
        agent: 'claude',
        name: `claude · ${env.name}`,
        address: `spawn:claude@${selector}`,
        hostKey: runtimeHostKey,
        detail: `Claude remote worker on ${env.name} (${selector})`,
        hostBadge: env.name
      }),
      makeEntry({
        agent: 'codex',
        name: `codex · ${env.name}`,
        address: `spawn:codex@${selector}`,
        hostKey: runtimeHostKey,
        detail: `Codex remote worker on ${env.name} (${selector})`,
        hostBadge: env.name
      })
    )
  }

  const clientEntries = buildClientDelegateEntries(options?.clientCatalog, isRemoteSession)
  return isRemoteSession
    ? [...clientEntries, ...remoteEntries]
    : [...remoteEntries, ...clientEntries]
}

export function useCrossHostComposerAgentMentions(activeRuntimeEnvironmentId?: string | null): {
  mentions: readonly NativeChatRoomMention[]
  referenceOf: (value: string) => OrchestrationAgentReference | undefined
  mentionOf: (value: string) => NativeChatRoomMention | undefined
} {
  const rawEnvironments = useAppStateValue((state) => state.runtimeEnvironments)
  const removedIds = useAppStateValue((state) => state.removedRuntimeEnvironmentIds)
  const clientCatalog = useSyncExternalStore(
    subscribeClientCatalog,
    getClientCatalogSnapshot,
    () => null
  )

  useEffect(() => {
    ensureClientCatalogLoaded()
  }, [activeRuntimeEnvironmentId])

  return useMemo(() => {
    const active = (rawEnvironments ?? []).filter((env) => !removedIds?.has(env.id))
    const entries = buildCrossHostComposerAgentMentions(active, {
      activeRuntimeEnvironmentId,
      clientCatalog
    })
    const byValue = new Map(entries.map((entry) => [entry.value, entry]))
    return {
      mentions: entries.map((entry) => entry.mention),
      referenceOf: (value: string) => byValue.get(value)?.reference,
      mentionOf: (value: string) => byValue.get(value)?.mention
    }
  }, [rawEnvironments, removedIds, activeRuntimeEnvironmentId, clientCatalog])
}
