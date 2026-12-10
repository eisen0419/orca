import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  getCrossHostInlineSessionByTabId,
  getCrossHostInlineSessionsForLocalWorktree
} from '@/lib/agent-session/launch/cross-host/cross-host-inline-session-registry'
import {
  callRemoteRuntime,
  provisionScratchRemoteRepository
} from '@/lib/agent-session/launch/cross-host/cross-host-stock-file-sync'
import { runtimeEnvironmentIdOrLocalUnlessTwin } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { isFloatingWorkspaceId } from '../../../../../shared/workspace/identity/floating-workspace-worktree'
import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'

export type PairedRemoteBrowserHost = {
  id: string
  name: string
  alwaysOn: boolean
}

type RemoteWorktreeListPayload = {
  worktrees?: readonly {
    id: string
    path?: string
    displayName?: string
    isArchived?: boolean
  }[]
}

const cachedRemoteWorktreeByPair = new Map<string, string>()

export function resetCrossHostRemoteBrowserCacheForTests(): void {
  cachedRemoteWorktreeByPair.clear()
}

function sortPairedHosts(
  environments: NonNullable<AppState['runtimeEnvironments']>,
  removedIds: AppState['removedRuntimeEnvironmentIds']
): PairedRemoteBrowserHost[] {
  const active = environments.filter((env) => !removedIds?.has(env.id))
  if (active.length === 0) {
    return []
  }
  return active
    .map((env) => ({
      id: env.id,
      name: env.name.trim() || env.id,
      alwaysOn: Boolean(env.alwaysOn)
    }))
    .sort((left, right) => {
      if (left.alwaysOn !== right.alwaysOn) {
        return left.alwaysOn ? -1 : 1
      }
      return left.name.localeCompare(right.name)
    })
}

export function listPairedRemoteBrowserHosts(
  state: AppState,
  worktreeId: string
): PairedRemoteBrowserHost[] {
  if (!worktreeId || isFloatingWorkspaceId(worktreeId)) {
    return []
  }
  // Pure remote workspaces are locked to their own remote host and never offer a local browser choice.
  if (runtimeEnvironmentIdOrLocalUnlessTwin(state, worktreeId) !== null) {
    return []
  }
  return sortPairedHosts(state.runtimeEnvironments ?? [], state.removedRuntimeEnvironmentIds)
}

export function usePairedRemoteBrowserHosts(
  worktreeId: string
): readonly PairedRemoteBrowserHost[] {
  const { runtimeEnvironments, removedIds, owningRuntimeId } = useAppStore(
    useShallow((state) => ({
      runtimeEnvironments: state.runtimeEnvironments,
      removedIds: state.removedRuntimeEnvironmentIds,
      owningRuntimeId:
        !worktreeId || isFloatingWorkspaceId(worktreeId)
          ? '__floating__'
          : runtimeEnvironmentIdOrLocalUnlessTwin(state, worktreeId)
    }))
  )
  return useMemo(() => {
    if (owningRuntimeId !== null) {
      return []
    }
    return sortPairedHosts(runtimeEnvironments ?? [], removedIds)
  }, [owningRuntimeId, removedIds, runtimeEnvironments])
}

/** Returns the remote environment ID of the active tab in `groupId` if it is an inline cross-host session or remote browser tab. */
export function resolveActiveGroupRemoteEnvironmentId(
  state: AppState,
  worktreeId: string,
  groupId: string
): string | null {
  const group = (state.groupsByWorktree[worktreeId] ?? []).find((g) => g.id === groupId)
  const activeTabId = group?.activeTabId
  if (!activeTabId) {
    return null
  }
  const inlineSession = getCrossHostInlineSessionByTabId(activeTabId)
  if (inlineSession) {
    return inlineSession.remoteEnvironmentId
  }
  const unified = (state.unifiedTabsByWorktree[worktreeId] ?? []).find((t) => t.id === activeTabId)
  if (unified?.contentType === 'browser') {
    const page = (state.browserPagesByWorkspace[unified.entityId] ?? [])[0]
    if (page?.browserRuntimeEnvironmentId) {
      return page.browserRuntimeEnvironmentId
    }
  }
  return null
}

function extractPathBasename(filePath: string | undefined): string {
  if (!filePath) {
    return ''
  }
  const trimmed = filePath.replace(/[/\\]+$/, '')
  const parts = trimmed.split(/[/\\]/)
  return (parts.at(-1) ?? '').toLowerCase()
}

export async function resolveRemoteBrowserWorktreeId(
  localWorktreeId: string,
  remoteEnvironmentId: string,
  options?: { forceRefresh?: boolean }
): Promise<string> {
  const cacheKey = `${localWorktreeId}::${remoteEnvironmentId}`
  const state = useAppStore.getState()
  if (options?.forceRefresh) {
    cachedRemoteWorktreeByPair.delete(cacheKey)
  } else {
    const openTabs = state.unifiedTabsByWorktree?.[localWorktreeId] ?? []
    for (const tab of openTabs) {
      const openSession = getCrossHostInlineSessionByTabId(tab.id)
      if (
        openSession?.remoteEnvironmentId === remoteEnvironmentId &&
        openSession.remoteWorktreeId
      ) {
        cachedRemoteWorktreeByPair.set(cacheKey, openSession.remoteWorktreeId)
        return openSession.remoteWorktreeId
      }
    }
    const inlineMatch = getCrossHostInlineSessionsForLocalWorktree(localWorktreeId).find(
      (entry) => entry.remoteEnvironmentId === remoteEnvironmentId
    )
    if (inlineMatch?.remoteWorktreeId) {
      cachedRemoteWorktreeByPair.set(cacheKey, inlineMatch.remoteWorktreeId)
      return inlineMatch.remoteWorktreeId
    }

    const cached = cachedRemoteWorktreeByPair.get(cacheKey)
    if (cached) {
      return cached
    }
  }

  const localWorktree = (state.allWorktrees?.() ?? []).find((wt) => wt.id === localWorktreeId)
  const localBase = extractPathBasename(localWorktree?.path)

  const listReply = await callRemoteRuntime<RemoteWorktreeListPayload>(
    remoteEnvironmentId,
    'worktree.list',
    {}
  )
  if (listReply.ok && listReply.result.worktrees && listReply.result.worktrees.length > 0) {
    const candidates = listReply.result.worktrees
    const matchedByName = localBase
      ? candidates.find(
          (wt) =>
            !wt.isArchived &&
            (extractPathBasename(wt.path) === localBase ||
              (wt.displayName ?? '').trim().toLowerCase() === localBase)
        )
      : undefined
    const chosen = matchedByName ?? candidates.find((wt) => !wt.isArchived) ?? candidates[0]
    if (chosen?.id) {
      cachedRemoteWorktreeByPair.set(cacheKey, chosen.id)
      return chosen.id
    }
  }

  const provisioned = await provisionScratchRemoteRepository({
    targetEnvironmentId: remoteEnvironmentId,
    repoDisplayName: localWorktree?.displayName || localBase || 'remote-browser',
    localRepoId: localWorktree?.repoId || localWorktreeId,
    callRemote: callRemoteRuntime
  })
  const wtReply = await callRemoteRuntime<RemoteWorktreeListPayload>(
    remoteEnvironmentId,
    'worktree.list',
    { repo: `id:${provisioned.repo.id}` }
  )
  const freshId = wtReply.ok ? wtReply.result.worktrees?.[0]?.id : undefined
  if (!freshId) {
    throw new Error('Remote host created project without an initial worktree')
  }
  cachedRemoteWorktreeByPair.set(cacheKey, freshId)
  return freshId
}
