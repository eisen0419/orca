import React, { useEffect, useMemo, useSyncExternalStore } from 'react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { OrchestrationAgentReference } from '../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import type { CrossHostDelegateCatalogResult } from '../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import type { NativeChatRoomMention } from './composer/native-chat-composer-types'
import {
  DEFAULT_FALLBACK_CLIENT_AGENTS,
  decodeCrossHostPickValue,
  encodeCrossHostPickValue,
  ensureCrossHostClientCatalogLoaded,
  getCrossHostClientCatalogSnapshot,
  resetCrossHostClientCatalogCacheForTests,
  subscribeCrossHostClientCatalog,
  useCrossHostClientDelegateCatalog
} from './cross-host-client-catalog-store'
import {
  buildCrossHostDelegateModelReference,
  toCrossHostModelKey,
  useCrossHostModelPickerPreferences,
  type CrossHostModelPickerPreferences
} from './cross-host-model-picker-preferences'

export {
  decodeCrossHostPickValue,
  encodeCrossHostPickValue,
  resetCrossHostClientCatalogCacheForTests,
  useCrossHostClientDelegateCatalog
}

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
  pickerPreferences?: CrossHostModelPickerPreferences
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
  isRemoteCoordinatorSession: boolean,
  prefs?: CrossHostModelPickerPreferences
): CrossHostComposerAgentEntry[] {
  const machineLabel = catalog?.machineName?.trim() || 'Client Mac'
  const agents =
    catalog && catalog.agents.length > 0 ? catalog.agents : DEFAULT_FALLBACK_CLIENT_AGENTS
  const entries: CrossHostComposerAgentEntry[] = []

  for (const agentGroup of agents) {
    if (isRemoteCoordinatorSession) {
      if (agentGroup.models.length === 0) {
        entries.push(
          makeEntry({
            agent: agentGroup.agent,
            name: `${agentGroup.label} · ${machineLabel}`,
            address: `delegate:${agentGroup.agent}@client`,
            hostKey: LOCAL_EXECUTION_HOST_ID,
            detail: `Run ${agentGroup.label} on ${machineLabel}`,
            note: '免弹窗直答',
            hostBadge: machineLabel
          })
        )
        continue
      }
      const orderedModels = [...agentGroup.models].sort((left, right) => {
        const leftFav = prefs?.favorites.includes(toCrossHostModelKey(agentGroup.agent, left.id))
        const rightFav = prefs?.favorites.includes(toCrossHostModelKey(agentGroup.agent, right.id))
        if (Boolean(leftFav) !== Boolean(rightFav)) {
          return leftFav ? -1 : 1
        }
        if (Boolean(left.isDefault) !== Boolean(right.isDefault)) {
          return left.isDefault ? -1 : 1
        }
        return 0
      })
      for (const model of orderedModels) {
        const built = buildCrossHostDelegateModelReference({ agentGroup, model, prefs })
        entries.push(
          makeEntry({
            agent: agentGroup.agent,
            name: built.reference.label,
            address: built.reference.address,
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
        const built = buildCrossHostDelegateModelReference({ agentGroup, model, prefs })
        entries.push(
          makeEntry({
            agent: agentGroup.agent,
            name: built.reference.label,
            address: built.reference.address,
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

  const clientEntries = buildClientDelegateEntries(
    options?.clientCatalog,
    isRemoteSession,
    options?.pickerPreferences
  )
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
    subscribeCrossHostClientCatalog,
    getCrossHostClientCatalogSnapshot,
    () => null
  )
  const pickerPreferences = useCrossHostModelPickerPreferences()

  useEffect(() => {
    ensureCrossHostClientCatalogLoaded()
  }, [activeRuntimeEnvironmentId])

  return useMemo(() => {
    const active = (rawEnvironments ?? []).filter((env) => !removedIds?.has(env.id))
    const entries = buildCrossHostComposerAgentMentions(active, {
      activeRuntimeEnvironmentId,
      clientCatalog,
      pickerPreferences
    })
    const byValue = new Map(entries.map((entry) => [entry.value, entry]))
    return {
      mentions: entries.map((entry) => entry.mention),
      referenceOf: (value: string) =>
        byValue.get(value)?.reference ?? decodeCrossHostPickValue(value) ?? undefined,
      mentionOf: (value: string) => byValue.get(value)?.mention
    }
  }, [rawEnvironments, removedIds, activeRuntimeEnvironmentId, clientCatalog, pickerPreferences])
}
