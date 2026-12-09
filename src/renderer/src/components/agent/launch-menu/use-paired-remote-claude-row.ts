import { useEffect, useMemo, useState } from 'react'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { NewTabAgentMenuRow } from '../../../../../shared/agent-launch/picker/agent-launch-picker-rows'
import type { AgentPickerEntry } from '../../../../../shared/agent-launch/picker/agent-launch-picker'
import { readHostStructuredAgentsForRuntime } from '@/runtime/native-chat/agent-catalogs/host-structured-agents'
import { useAppStateValue } from '@/store/retained-views/app-state-view'

type ProbeRecord = {
  hasClaude: boolean
  checkedAt: number
  settled: boolean
}

const PROBE_FAILURE_RETRY_MS = 60_000
const ALWAYS_ON_PROBE_FAILURE_RETRY_MS = 5_000
const probeCache = new Map<string, ProbeRecord>()
const inflightProbes = new Map<string, Promise<boolean>>()
const probeListeners = new Set<() => void>()

function notifyProbeListeners(): void {
  for (const listener of probeListeners) {
    listener()
  }
}

function subscribeProbeCache(listener: () => void): () => void {
  probeListeners.add(listener)
  return () => {
    probeListeners.delete(listener)
  }
}

async function probeEnvironmentHasClaude(environmentId: string, cacheKey: string): Promise<boolean> {
  const existingInflight = inflightProbes.get(cacheKey)
  if (existingInflight) {
    return existingInflight
  }
  const promise = (async (): Promise<boolean> => {
    try {
      const response = await window.api?.runtimeEnvironments?.call({
        selector: environmentId,
        method: 'agent.installed',
        timeoutMs: 4500,
        background: true
      })
      if (!response || !response.ok) {
        probeCache.set(cacheKey, { hasClaude: false, checkedAt: Date.now(), settled: false })
        notifyProbeListeners()
        return false
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: agent.installed returns { agents: { id: string }[] } over the typed runtime RPC envelope; optional chaining guards runtime shape.
      const result = response.result as { agents?: readonly { id?: string }[] } | undefined
      const hasClaude = Boolean(result?.agents?.some((agent) => agent.id === 'claude'))
      probeCache.set(cacheKey, { hasClaude, checkedAt: Date.now(), settled: true })
      notifyProbeListeners()
      return hasClaude
    } catch {
      probeCache.set(cacheKey, { hasClaude: false, checkedAt: Date.now(), settled: false })
      notifyProbeListeners()
      return false
    } finally {
      inflightProbes.delete(cacheKey)
    }
  })()
  inflightProbes.set(cacheKey, promise)
  return promise
}

export function resolveCrossHostRowEnvironmentName(
  workspaceExecutionHostId: ExecutionHostId | string | undefined,
  rowExecutionHostId: ExecutionHostId | string | undefined,
  environments: readonly { id: string; name: string }[]
): string | null {
  if (workspaceExecutionHostId !== LOCAL_EXECUTION_HOST_ID || !rowExecutionHostId) {
    return null
  }
  const parsed = parseExecutionHostId(rowExecutionHostId)
  if (parsed?.kind !== 'runtime') {
    return null
  }
  return environments.find((env) => env.id === parsed.environmentId)?.name ?? null
}

export function decorateCrossHostPickerEntry(
  entry: AgentPickerEntry,
  workspaceExecutionHostId: ExecutionHostId | string | undefined,
  environments: readonly { id: string; name: string }[],
  fallback: (item: AgentPickerEntry) => AgentPickerEntry
): AgentPickerEntry {
  const remoteEnvName = resolveCrossHostRowEnvironmentName(
    workspaceExecutionHostId,
    entry.rows[0]?.executionHostId,
    environments
  )
  if (!remoteEnvName) {
    return fallback(entry)
  }
  const baseLabel = entry.label
  return {
    ...entry,
    label: `${baseLabel} · ${remoteEnvName}`,
    aliases: [entry.agent, baseLabel, remoteEnvName, `${baseLabel} ${remoteEnvName}`],
    surfaces: ['chat'],
    defaultSurface: 'chat',
    coherentCatalog: true
  }
}

export function orderCrossHostPickerEntriesFirst(
  entries: readonly AgentPickerEntry[],
  workspaceExecutionHostId: ExecutionHostId | string | undefined,
  environments: readonly { id: string; name: string }[]
): AgentPickerEntry[] {
  const isCrossHost = (item: AgentPickerEntry) =>
    Boolean(
      resolveCrossHostRowEnvironmentName(
        workspaceExecutionHostId,
        item.rows[0]?.executionHostId,
        environments
      )
    )
  return [...entries.filter(isCrossHost), ...entries.filter((item) => !isCrossHost(item))]
}

export function useRowsWithPairedRemoteClaude(
  baseRows: NewTabAgentMenuRow[],
  shouldAcquireForLocalWorkspace: boolean
): NewTabAgentMenuRow[] {
  const hasLocalReadyClaude = baseRows.some(
    (row) => row.agent === 'claude' && row.kind !== 'chat-unavailable' && !('setup' in row && row.setup)
  )
  const pairedRow = usePairedRemoteClaudeRow(shouldAcquireForLocalWorkspace && !hasLocalReadyClaude)
  return pairedRow ? [pairedRow, ...baseRows.filter((row) => row.agent !== 'claude')] : baseRows
}

function rankPairedClaudeEnvironment(name: string, alwaysOn?: boolean): number {
  if (alwaysOn) {
    return -1
  }
  const lower = name.toLowerCase()
  if (lower.includes('macmini') || lower.includes('mac-mini')) {
    return 0
  }
  if (lower.includes('claude')) {
    return 1
  }
  return 2
}

/**
 * When a local workspace has no active local Claude installation (e.g. Claude runs exclusively
 * on a dedicated paired machine), offer a Native Chat row backed by that paired runtime host.
 */
export function usePairedRemoteClaudeRow(enabled: boolean): NewTabAgentMenuRow | null {
  const rawEnvironments = useAppStateValue((state) => state.runtimeEnvironments)
  const removedIds = useAppStateValue((state) => state.removedRuntimeEnvironmentIds)
  const environments = useMemo(
    () =>
      (rawEnvironments ?? [])
        .filter((env) => !removedIds?.has(env.id))
        .map((env) => ({
          id: env.id,
          name: env.name,
          alwaysOn: env.alwaysOn === true,
          revision: env.pairingRevision ?? env.createdAt
        })),
    [rawEnvironments, removedIds]
  )
  const [probeVersion, setProbeVersion] = useState(0)

  useEffect(() => {
    if (!enabled || environments.length === 0) {
      return
    }
    const unsubscribe = subscribeProbeCache(() => setProbeVersion((v) => v + 1))
    const now = Date.now()
    for (const env of environments) {
      const cacheKey = `${env.id}:${env.revision}`
      const cached = probeCache.get(cacheKey)
      const retryMs = env.alwaysOn ? ALWAYS_ON_PROBE_FAILURE_RETRY_MS : PROBE_FAILURE_RETRY_MS
      if (cached && (cached.settled || now - cached.checkedAt < retryMs)) {
        continue
      }
      const runtimeHostId = toRuntimeExecutionHostId(env.id)
      const knownStructured = readHostStructuredAgentsForRuntime(runtimeHostId, null)
      if (knownStructured?.some((entry) => entry.agent === 'claude')) {
        probeCache.set(cacheKey, { hasClaude: true, checkedAt: now, settled: true })
        continue
      }
      void probeEnvironmentHasClaude(env.id, cacheKey)
    }
    return unsubscribe
  }, [enabled, environments])

  return useMemo(() => {
    void probeVersion
    if (!enabled || environments.length === 0) {
      return null
    }
    const ordered = [...environments].sort(
      (a, b) =>
        rankPairedClaudeEnvironment(a.name, a.alwaysOn) -
        rankPairedClaudeEnvironment(b.name, b.alwaysOn)
    )
    for (const env of ordered) {
      const runtimeHostId = toRuntimeExecutionHostId(env.id)
      const knownStructured = readHostStructuredAgentsForRuntime(runtimeHostId, null)
      const cacheKey = `${env.id}:${env.revision}`
      const cached = probeCache.get(cacheKey)
      if (
        cached?.hasClaude ||
        knownStructured?.some((entry) => entry.agent === 'claude')
      ) {
        return {
          kind: 'chat',
          agent: 'claude',
          executionHostId: runtimeHostId
        }
      }
    }
    return null
  }, [enabled, environments, probeVersion])
}
