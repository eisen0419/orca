import type {
  CrossHostGitDeltaEntry,
  CrossHostGitDeltaResult,
  CrossHostGitFileWrite
} from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import type { GitStatusResult } from '../../../../../../shared/git/status/git-status-types'
import {
  applyPushDeltaToRemote,
  resolveCrossHostSyncConflict
} from './cross-host-live-folder-sync-conflict'
import {
  computeSha256HexFromBase64,
  DEFAULT_CROSS_HOST_LIVE_SYNC_DEPS,
  readRemoteFileBase64ForSync,
  type CrossHostLiveSyncDeps,
  type CrossHostLiveSyncTickResult,
  type CrossHostPairSyncState,
  type CrossHostSyncConflict
} from './cross-host-live-folder-sync-state'
import { isExcludedClientCrossHostPath } from './sync-cross-host-workspace-matching'

export { resolveCrossHostSyncConflict }
export {
  buildCrossHostPairKey,
  computeSha256HexFromBase64,
  getOrCreateCrossHostPairSyncState,
  resetCrossHostLiveSyncStateForTests,
  seedCrossHostPairBaseline,
  type CrossHostLiveSyncDeps,
  type CrossHostLiveSyncTickResult,
  type CrossHostPairSyncState,
  type CrossHostSyncConflict
} from './cross-host-live-folder-sync-state'

export async function runCrossHostPairLiveSyncTick(
  pair: CrossHostPairSyncState,
  deps: CrossHostLiveSyncDeps = DEFAULT_CROSS_HOST_LIVE_SYNC_DEPS
): Promise<CrossHostLiveSyncTickResult> {
  if (pair.inFlight) {
    return pair.inFlight
  }
  const run = executePairSyncTick(pair, deps).finally(() => {
    pair.inFlight = null
  })
  pair.inFlight = run
  return run
}

async function executePairSyncTick(
  pair: CrossHostPairSyncState,
  deps: CrossHostLiveSyncDeps
): Promise<CrossHostLiveSyncTickResult> {
  const localSelector = `id:${pair.localWorktreeId}`
  const remoteSelector = `id:${pair.remoteWorktreeId}`
  const baselinePaths = [...pair.baselineHashByPath.keys()]

  const localDeltaCall = await deps.callLocal('crossHostGitBundle.delta', {
    worktree: localSelector,
    knownHashes: Object.fromEntries(pair.baselineHashByPath),
    baselinePaths
  })
  if (!localDeltaCall.ok || !localDeltaCall.result) {
    throw new Error(localDeltaCall.error?.message ?? 'Failed scanning local worktree delta')
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostGitBundle.delta returns CrossHostGitDeltaResult.
  const localDelta = localDeltaCall.result as CrossHostGitDeltaResult
  if (localDelta.headSha) {
    pair.lastSyncedLocalHeadSha ??= localDelta.headSha
  }

  const remoteStatusRes = await deps.callRemote<GitStatusResult>(
    pair.remoteEnvironmentId,
    'git.status',
    { worktree: remoteSelector }
  )
  if (!remoteStatusRes.ok) {
    throw new Error(remoteStatusRes.message)
  }
  const remoteHead = remoteStatusRes.result.head ?? null
  if (remoteHead && !pair.lastSyncedRemoteHeadSha) {
    pair.lastSyncedRemoteHeadSha = remoteHead
  }

  const remoteDirtyWrites = new Set<string>()
  const remoteDirtyDeletes = new Set<string>()
  for (const entry of remoteStatusRes.result.entries ?? []) {
    if (!isExcludedClientCrossHostPath(entry.path)) {
      if (entry.status === 'deleted') {
        remoteDirtyDeletes.add(entry.path)
      } else {
        remoteDirtyWrites.add(entry.path)
      }
    }
    if (
      entry.oldPath &&
      entry.status === 'renamed' &&
      !isExcludedClientCrossHostPath(entry.oldPath)
    ) {
      remoteDirtyDeletes.add(entry.oldPath)
    }
  }

  if (remoteHead && pair.lastSyncedRemoteHeadSha && remoteHead !== pair.lastSyncedRemoteHeadSha) {
    type CompareItem = { path: string; status?: string; oldPath?: string }
    const compareRes = await deps.callRemote<{ entries?: CompareItem[]; files?: CompareItem[] }>(
      pair.remoteEnvironmentId,
      'git.branchCompare',
      { worktree: remoteSelector, baseRef: pair.lastSyncedRemoteHeadSha }
    )
    if (compareRes.ok) {
      for (const file of compareRes.result.entries ?? compareRes.result.files ?? []) {
        if (isExcludedClientCrossHostPath(file.path)) {
          continue
        }
        if (file.oldPath && !isExcludedClientCrossHostPath(file.oldPath)) {
          remoteDirtyDeletes.add(file.oldPath)
        }
        if (file.status === 'deleted' || file.status === 'D') {
          if (!remoteDirtyWrites.has(file.path)) {
            remoteDirtyDeletes.add(file.path)
          }
        } else if (!remoteDirtyDeletes.has(file.path)) {
          remoteDirtyWrites.add(file.path)
        }
      }
    }
    pair.lastSyncedRemoteHeadSha = remoteHead
  }

  const localEntryByPath = new Map<string, CrossHostGitDeltaEntry>()
  for (const entry of localDelta.entries) {
    if (!isExcludedClientCrossHostPath(entry.relativePath)) {
      localEntryByPath.set(entry.relativePath, entry)
    }
  }
  const localDeletedSet = new Set(
    localDelta.deletedPaths.filter((relPath) => !isExcludedClientCrossHostPath(relPath))
  )
  const candidatePaths = new Set<string>([
    ...localEntryByPath.keys(),
    ...localDeletedSet,
    ...remoteDirtyWrites,
    ...remoteDirtyDeletes,
    ...baselinePaths
  ])

  const pushWrites: CrossHostGitFileWrite[] = []
  const pushDeletes: string[] = []
  const pullWrites: CrossHostGitFileWrite[] = []
  const pullDeletes: string[] = []
  const conflicts: CrossHostSyncConflict[] = []

  for (const relPath of candidatePaths) {
    if (isExcludedClientCrossHostPath(relPath)) {
      continue
    }
    const baselineSha = pair.baselineHashByPath.get(relPath)
    const localEntry = localEntryByPath.get(relPath)
    const localDeleted = localDeletedSet.has(relPath)
    const localChanged = localDeleted
      ? baselineSha !== undefined || !remoteDirtyDeletes.has(relPath)
      : localEntry !== undefined && localEntry.sha256 !== baselineSha

    let remoteDeleted = remoteDirtyDeletes.has(relPath)
    let remoteSha: string | undefined
    let remoteContentBase64: string | null = null
    let remoteInspected = false

    if (!remoteDeleted && (remoteDirtyWrites.has(relPath) || baselineSha !== undefined)) {
      remoteInspected = true
      const statRes = await deps.callRemote<{ size: number; mtime: number; isDirectory: boolean }>(
        pair.remoteEnvironmentId,
        'files.stat',
        { worktree: remoteSelector, relativePath: relPath }
      )
      if (!statRes.ok || statRes.result.isDirectory) {
        remoteDeleted = true
      } else {
        const cached = pair.remoteStatCacheByPath.get(relPath)
        if (
          cached &&
          cached.mtime === statRes.result.mtime &&
          cached.size === statRes.result.size
        ) {
          remoteSha = cached.sha256
        }
        if (!remoteSha || remoteSha !== baselineSha) {
          remoteContentBase64 = await readRemoteFileBase64ForSync(
            deps.callRemote,
            pair.remoteEnvironmentId,
            remoteSelector,
            relPath
          )
          remoteSha = await computeSha256HexFromBase64(remoteContentBase64)
          pair.remoteStatCacheByPath.set(relPath, {
            mtime: statRes.result.mtime,
            size: statRes.result.size,
            sha256: remoteSha
          })
        }
      }
    }

    const remoteChanged = remoteDeleted
      ? baselineSha !== undefined || remoteDirtyDeletes.has(relPath)
      : remoteInspected && remoteSha !== undefined && remoteSha !== baselineSha

    if (!localChanged && !remoteChanged) {
      pair.pendingConflictsByPath.delete(relPath)
      continue
    }
    if (localDeleted && remoteDeleted) {
      pair.baselineHashByPath.delete(relPath)
      pair.remoteStatCacheByPath.delete(relPath)
      pair.pendingConflictsByPath.delete(relPath)
      continue
    }
    if (localEntry && remoteSha && localEntry.sha256 === remoteSha) {
      pair.baselineHashByPath.set(relPath, remoteSha)
      pair.pendingConflictsByPath.delete(relPath)
      continue
    }
    if (localChanged && !remoteChanged) {
      if (localDeleted) {
        pushDeletes.push(relPath)
        pair.baselineHashByPath.delete(relPath)
        pair.remoteStatCacheByPath.delete(relPath)
      } else if (localEntry?.contentBase64 !== undefined) {
        pushWrites.push({ relativePath: relPath, contentBase64: localEntry.contentBase64 })
        pair.baselineHashByPath.set(relPath, localEntry.sha256)
        pair.remoteStatCacheByPath.delete(relPath)
      }
      pair.pendingConflictsByPath.delete(relPath)
      continue
    }
    if (remoteChanged && !localChanged) {
      if (remoteDeleted) {
        pullDeletes.push(relPath)
        pair.baselineHashByPath.delete(relPath)
        pair.remoteStatCacheByPath.delete(relPath)
      } else if (remoteSha) {
        const contentBase64 =
          remoteContentBase64 ??
          (await readRemoteFileBase64ForSync(
            deps.callRemote,
            pair.remoteEnvironmentId,
            remoteSelector,
            relPath
          ))
        pullWrites.push({ relativePath: relPath, contentBase64 })
        pair.baselineHashByPath.set(relPath, remoteSha)
      }
      pair.pendingConflictsByPath.delete(relPath)
      continue
    }
    const conflict: CrossHostSyncConflict = {
      relativePath: relPath,
      localSha256: localDeleted ? null : (localEntry?.sha256 ?? null),
      remoteSha256: remoteDeleted ? null : (remoteSha ?? null),
      remoteContentBase64,
      remoteDeleted
    }
    pair.pendingConflictsByPath.set(relPath, conflict)
    conflicts.push(conflict)
  }

  await applyPushDeltaToRemote(pair, pushWrites, pushDeletes, deps)
  if (pullWrites.length > 0 || pullDeletes.length > 0) {
    const localApply = await deps.callLocal('crossHostGitBundle.apply', {
      worktree: localSelector,
      fileDelta: { writes: pullWrites, deletes: pullDeletes }
    })
    if (!localApply.ok) {
      throw new Error(localApply.error?.message ?? 'Failed applying remote file edits locally')
    }
  }
  return {
    pushedWrites: pushWrites.length,
    pushedDeletes: pushDeletes.length,
    pulledWrites: pullWrites.length,
    pulledDeletes: pullDeletes.length,
    conflicts
  }
}
