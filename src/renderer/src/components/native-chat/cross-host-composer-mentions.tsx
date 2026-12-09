import React, { useMemo } from 'react'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type { OrchestrationAgentReference } from '../../../../shared/orchestration/mailbox/orchestration-agent-reference'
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

export function buildCrossHostComposerAgentMentions(
  environments: readonly CrossHostEnvironmentSummary[]
): CrossHostComposerAgentEntry[] {
  if (environments.length === 0) {
    return []
  }
  const ordered = [...environments].sort((left, right) => {
    if (Boolean(left.alwaysOn) !== Boolean(right.alwaysOn)) {
      return left.alwaysOn ? -1 : 1
    }
    return left.name.localeCompare(right.name)
  })
  const entries: CrossHostComposerAgentEntry[] = []
  for (const env of ordered) {
    const selector = sanitizeHostToken(env.name, env.id)
    const runtimeHostKey = toRuntimeExecutionHostId(env.id)
    entries.push(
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
  entries.push(
    makeEntry({
      agent: 'codex',
      name: 'codex · local',
      address: 'spawn:codex@local',
      hostKey: LOCAL_EXECUTION_HOST_ID,
      detail: 'Codex local worker on this machine'
    }),
    makeEntry({
      agent: 'antigravity',
      name: 'antigravity · local',
      address: 'spawn:antigravity@local',
      hostKey: LOCAL_EXECUTION_HOST_ID,
      detail: 'Antigravity local worker on this machine'
    })
  )
  return entries
}

export function useCrossHostComposerAgentMentions(): {
  mentions: readonly NativeChatRoomMention[]
  referenceOf: (value: string) => OrchestrationAgentReference | undefined
  mentionOf: (value: string) => NativeChatRoomMention | undefined
} {
  const rawEnvironments = useAppStateValue((state) => state.runtimeEnvironments)
  const removedIds = useAppStateValue((state) => state.removedRuntimeEnvironmentIds)
  return useMemo(() => {
    const active = (rawEnvironments ?? []).filter((env) => !removedIds?.has(env.id))
    const entries = buildCrossHostComposerAgentMentions(active)
    const byValue = new Map(entries.map((entry) => [entry.value, entry]))
    return {
      mentions: entries.map((entry) => entry.mention),
      referenceOf: (value: string) => byValue.get(value)?.reference,
      mentionOf: (value: string) => byValue.get(value)?.mention
    }
  }, [rawEnvironments, removedIds])
}
