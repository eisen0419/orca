import { useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { NewTabAgentMenuRow } from '../../../../../shared/agent-launch/picker/agent-launch-picker-rows'
import type { AgentPickerEntry } from '../../../../../shared/agent-launch/picker/agent-launch-picker'
import { useAppStore } from '@/store/index'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import { runtimeStatusSubscriptionsFor } from '@/store/slices/runtime-status/views/runtime-status-subscriptions'

type ProbeRecord = {
  hasClaude: boolean
  checkedAt: number
  settled: boolean
}

type InstalledAgentEntry = string | { id?: string; agent?: string }

type PreflightInstalledAgentsReply = {
  agents?: readonly InstalledAgentEntry[]
  settings?: {
    disabledTuiAgents?: readonly string[]
  }
}

const PROBE_FAILURE_RETRY_MS = 15_000
const ALWAYS_ON_PROBE_FAILURE_RETRY_MS = 5_000
const ACTIVE_MENU_PROBE_RETRY_MS = 2_000
const PROBE_TIMEOUT_MS = 12_000
const probeCache = new Map<string, ProbeRecord>()
const inflightProbes = new Map<string, Promise<boolean>>()
const probeListeners = new Set<() => void>()

export function resetPairedRemoteClaudeProbeCacheForTests(): void {
  probeCache.clear()
  inflightProbes.clear()
  notifyProbeListeners()
}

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

function parseInstalledAgentsHasClaude(result: PreflightInstalledAgentsReply | undefined): boolean {
  if (!result || !Array.isArray(result.agents)) {
    return false
  }
  if (result.settings?.disabledTuiAgents?.includes('claude')) {
    return false
  }
  return result.agents.some((entry) =>
    typeof entry === 'string'
      ? entry === 'claude'
      : Boolean(entry && (entry.id === 'claude' || entry.agent === 'claude'))
  )
}

async function probeEnvironmentHasClaude(
  environmentId: string,
  cacheKey: string
): Promise<boolean> {
  const existingInflight = inflightProbes.get(cacheKey)
  if (existingInflight) {
    return existingInflight
  }
  const promise = (async (): Promise<boolean> => {
    try {
      const response = await window.api?.runtimeEnvironments?.call({
        selector: environmentId,
        method: 'preflight.installedAgents',
        params: {},
        timeoutMs: PROBE_TIMEOUT_MS,
        wake: true
      })
      if (!response || !response.ok) {
        probeCache.set(cacheKey, { hasClaude: false, checkedAt: Date.now(), settled: false })
        notifyProbeListeners()
        return false
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: preflight.installedAgents returns { agents: string[], settings?: { disabledTuiAgents?: string[] } } over IPC; parseInstalledAgentsHasClaude guards runtime shape.
      const result = response.result as PreflightInstalledAgentsReply | undefined
      const hasClaude = parseInstalledAgentsHasClaude(result)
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
    (row) =>
      row.agent === 'claude' && row.kind !== 'chat-unavailable' && !('setup' in row && row.setup)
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

export function pickPreferredPairedClaudeEnvironment<
  T extends { id: string; name: string; alwaysOn?: boolean }
>(environments: readonly T[], removedIds?: ReadonlySet<string>): T | null {
  const candidates = environments.filter((env) => !removedIds?.has(env.id))
  if (candidates.length === 0) {
    return null
  }
  return (
    [...candidates].sort(
      (a, b) =>
        rankPairedClaudeEnvironment(a.name, a.alwaysOn) -
        rankPairedClaudeEnvironment(b.name, b.alwaysOn)
    )[0] ?? null
  )
}

function schedulePairedClaudeProbes(
  environments: readonly { id: string; alwaysOn: boolean; revision: number }[],
  interactiveOpen: boolean
): void {
  const now = Date.now()
  for (const env of environments) {
    const cacheKey = `${env.id}:${env.revision}`
    const cached = probeCache.get(cacheKey)
    const retryMs = interactiveOpen
      ? ACTIVE_MENU_PROBE_RETRY_MS
      : env.alwaysOn
        ? ALWAYS_ON_PROBE_FAILURE_RETRY_MS
        : PROBE_FAILURE_RETRY_MS
    if (cached && (cached.settled || now - cached.checkedAt < retryMs)) {
      continue
    }
    void probeEnvironmentHasClaude(env.id, cacheKey)
  }
}

/**
 * Pre-warms paired-host Claude availability in the background at app startup and on host
 * reconnects so the Tab Bar "+" menu can render `Claude · <host>` on its very first frame.
 */
export function usePairedRemoteClaudePrewarm(): void {
  const rawEnvironments = useAppStore((state) => state.runtimeEnvironments)
  const removedIds = useAppStore((state) => state.removedRuntimeEnvironmentIds)
  const environments = useMemo(
    () =>
      (rawEnvironments ?? [])
        .filter((env) => !removedIds?.has(env.id))
        .map((env) => ({
          id: env.id,
          alwaysOn: env.alwaysOn === true,
          revision: env.pairingRevision ?? env.createdAt
        })),
    [rawEnvironments, removedIds]
  )

  useEffect(() => {
    if (environments.length === 0) {
      return
    }
    schedulePairedClaudeProbes(environments, false)
    const hostStatuses = runtimeStatusSubscriptionsFor(useAppStore)
    return hostStatuses.subscribeStatusChanges((change) => {
      if (change.ids.size === 0) {
        return
      }
      const touched = environments.filter((env) => change.ids.has(env.id))
      if (touched.length > 0) {
        schedulePairedClaudeProbes(touched, true)
      }
    })
  }, [environments])
}

function selectReadyPairedClaudeHostId(
  environments: readonly { id: string; name: string; alwaysOn: boolean; revision: number }[]
): ExecutionHostId | null {
  if (environments.length === 0) {
    return null
  }
  const ordered = [...environments].sort(
    (a, b) =>
      rankPairedClaudeEnvironment(a.name, a.alwaysOn) -
      rankPairedClaudeEnvironment(b.name, b.alwaysOn)
  )
  for (const env of ordered) {
    const cacheKey = `${env.id}:${env.revision}`
    if (probeCache.get(cacheKey)?.hasClaude) {
      return toRuntimeExecutionHostId(env.id)
    }
  }
  return null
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

  const remoteExecutionHostId = useSyncExternalStore(
    subscribeProbeCache,
    () => (enabled ? selectReadyPairedClaudeHostId(environments) : null),
    () => null
  )

  useEffect(() => {
    if (!enabled || environments.length === 0) {
      return
    }
    schedulePairedClaudeProbes(environments, true)
  }, [enabled, environments])

  return useMemo(
    () =>
      remoteExecutionHostId
        ? {
            kind: 'chat',
            agent: 'claude',
            executionHostId: remoteExecutionHostId
          }
        : null,
    [remoteExecutionHostId]
  )
}
