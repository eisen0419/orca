import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'

export type CrossHostInlineSessionBinding = {
  sessionId: string
  tabId: string
  localWorktreeId: string
  localWorktreePath: string
  localRepoId: string
  remoteEnvironmentId: string
  remoteEnvironmentName: string
  remoteExecutionHostId: ExecutionHostId
  remoteWorktreeId: string
  remoteWorktreePath: string
  remoteRepoId: string
  createdAt: number
}

const STORAGE_KEY = 'orca:cross-host-inline-sessions:v1'
const MAX_PERSISTED_BINDINGS = 200

const bySessionId = new Map<string, CrossHostInlineSessionBinding>()
const byTabId = new Map<string, CrossHostInlineSessionBinding>()
const listeners = new Set<() => void>()
let hydratedFromStorage = false

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function parseStoredBinding(raw: unknown): CrossHostInlineSessionBinding | null {
  if (!isRecord(raw)) {
    return null
  }
  if (
    !isNonEmptyString(raw.sessionId) ||
    !isNonEmptyString(raw.tabId) ||
    !isNonEmptyString(raw.localWorktreeId) ||
    !isNonEmptyString(raw.localWorktreePath) ||
    !isNonEmptyString(raw.localRepoId) ||
    !isNonEmptyString(raw.remoteEnvironmentId) ||
    !isNonEmptyString(raw.remoteEnvironmentName) ||
    !isNonEmptyString(raw.remoteExecutionHostId) ||
    !isNonEmptyString(raw.remoteWorktreeId) ||
    !isNonEmptyString(raw.remoteWorktreePath) ||
    !isNonEmptyString(raw.remoteRepoId)
  ) {
    return null
  }
  if (!raw.remoteExecutionHostId.startsWith('runtime:')) {
    return null
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: verified `runtime:` prefix matching ExecutionHostId template literal.
  const remoteExecutionHostId = raw.remoteExecutionHostId as ExecutionHostId
  return {
    sessionId: raw.sessionId,
    tabId: raw.tabId,
    localWorktreeId: raw.localWorktreeId,
    localWorktreePath: raw.localWorktreePath,
    localRepoId: raw.localRepoId,
    remoteEnvironmentId: raw.remoteEnvironmentId,
    remoteEnvironmentName: raw.remoteEnvironmentName,
    remoteExecutionHostId,
    remoteWorktreeId: raw.remoteWorktreeId,
    remoteWorktreePath: raw.remoteWorktreePath,
    remoteRepoId: raw.remoteRepoId,
    createdAt:
      typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
  }
}

function ensureHydrated(): void {
  if (hydratedFromStorage) {
    return
  }
  hydratedFromStorage = true
  try {
    const rawText = typeof window !== 'undefined' ? window.localStorage?.getItem(STORAGE_KEY) : null
    if (!rawText) {
      return
    }
    const parsed: unknown = JSON.parse(rawText)
    if (!Array.isArray(parsed)) {
      return
    }
    for (const item of parsed) {
      const binding = parseStoredBinding(item)
      if (binding) {
        bySessionId.set(binding.sessionId, binding)
        byTabId.set(binding.tabId, binding)
      }
    }
  } catch {
    // Ignore malformed or unavailable localStorage in headless test environments.
  }
}

function persistBindings(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return
    }
    const entries = [...bySessionId.values()]
      .sort((left, right) => right.createdAt - left.createdAt)
      .slice(0, MAX_PERSISTED_BINDINGS)
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener()
  }
}

export function subscribeCrossHostInlineSessions(listener: () => void): () => void {
  ensureHydrated()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function registerCrossHostInlineSession(binding: CrossHostInlineSessionBinding): void {
  ensureHydrated()
  const prior = bySessionId.get(binding.sessionId)
  if (prior && prior.tabId !== binding.tabId) {
    byTabId.delete(prior.tabId)
  }
  bySessionId.set(binding.sessionId, binding)
  byTabId.set(binding.tabId, binding)
  persistBindings()
  notifyListeners()
}

export function updateCrossHostInlineSessionTabId(sessionId: string, tabId: string): void {
  ensureHydrated()
  const existing = bySessionId.get(sessionId)
  if (!existing || existing.tabId === tabId) {
    return
  }
  byTabId.delete(existing.tabId)
  const updated: CrossHostInlineSessionBinding = { ...existing, tabId }
  bySessionId.set(sessionId, updated)
  byTabId.set(tabId, updated)
  persistBindings()
  notifyListeners()
}

export function unregisterCrossHostInlineSession(sessionId: string): void {
  ensureHydrated()
  const existing = bySessionId.get(sessionId)
  if (!existing) {
    return
  }
  bySessionId.delete(sessionId)
  byTabId.delete(existing.tabId)
  persistBindings()
  notifyListeners()
}

export function getCrossHostInlineSession(
  sessionId: string | null | undefined
): CrossHostInlineSessionBinding | null {
  if (!sessionId) {
    return null
  }
  ensureHydrated()
  return bySessionId.get(sessionId) ?? null
}

export function getCrossHostInlineSessionByTabId(
  tabId: string | null | undefined
): CrossHostInlineSessionBinding | null {
  if (!tabId) {
    return null
  }
  ensureHydrated()
  const direct = byTabId.get(tabId)
  if (direct) {
    return direct
  }
  const stripped = tabId.startsWith('structured-agent-session-')
    ? tabId.slice('structured-agent-session-'.length)
    : tabId.startsWith('agent-session:')
      ? tabId.slice('agent-session:'.length)
      : null
  return stripped ? (bySessionId.get(stripped) ?? null) : null
}

export function getCrossHostInlineSessionsForLocalWorktree(
  localWorktreeId: string | null | undefined
): CrossHostInlineSessionBinding[] {
  if (!localWorktreeId) {
    return []
  }
  ensureHydrated()
  const matches: CrossHostInlineSessionBinding[] = []
  for (const entry of bySessionId.values()) {
    if (entry.localWorktreeId === localWorktreeId) {
      matches.push(entry)
    }
  }
  return matches.sort((left, right) => right.createdAt - left.createdAt)
}

export function crossHostInlineSessionOwner(
  sessionId: string | null | undefined
): ExecutionHostId | null {
  return getCrossHostInlineSession(sessionId)?.remoteExecutionHostId ?? null
}

export function remapCrossHostMirroredFilePath(
  absolutePath: string,
  mirroredRemoteRoot: string | null | undefined,
  localWorktreeRoot: string
): string {
  if (!mirroredRemoteRoot) {
    return absolutePath
  }
  const normalizedRemote = mirroredRemoteRoot.replace(/\/+$/, '')
  const normalizedLocal = localWorktreeRoot.replace(/\/+$/, '')
  if (!normalizedRemote || !normalizedLocal) {
    return absolutePath
  }
  if (absolutePath === normalizedRemote) {
    return normalizedLocal
  }
  if (absolutePath.startsWith(`${normalizedRemote}/`)) {
    return `${normalizedLocal}${absolutePath.slice(normalizedRemote.length)}`
  }
  return absolutePath
}

export function resetCrossHostInlineSessionsForTests(): void {
  bySessionId.clear()
  byTabId.clear()
  hydratedFromStorage = true
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(STORAGE_KEY)
    }
  } catch {
    // Ignore in tests without localStorage.
  }
  notifyListeners()
}
