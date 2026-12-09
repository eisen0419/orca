import type {
  CrossHostGitBundleApplyResult,
  CrossHostGitDeltaResult,
  CrossHostGitFileWrite
} from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  DEFAULT_CROSS_HOST_LIVE_SYNC_DEPS,
  type CrossHostLiveSyncDeps,
  type CrossHostPairSyncState
} from './cross-host-live-folder-sync-state'
import { applyFileDeltaViaStockRemoteRpc } from './cross-host-stock-file-sync'

export async function applyPushDeltaToRemote(
  pair: CrossHostPairSyncState,
  writes: CrossHostGitFileWrite[],
  deletes: string[],
  deps: CrossHostLiveSyncDeps
): Promise<void> {
  if (writes.length === 0 && deletes.length === 0) {
    return
  }
  const remoteSelector = `id:${pair.remoteWorktreeId}`
  const remoteApply = await deps.callRemote<CrossHostGitBundleApplyResult>(
    pair.remoteEnvironmentId,
    'crossHostGitBundle.apply',
    { worktree: remoteSelector, fileDelta: { writes, deletes } }
  )
  if (!remoteApply.ok) {
    if (remoteApply.code === 'method_not_found') {
      await applyFileDeltaViaStockRemoteRpc({
        targetEnvironmentId: pair.remoteEnvironmentId,
        remoteWorktreeSelector: remoteSelector,
        fileDelta: { writes, deletes },
        callRemote: deps.callRemote
      })
    } else {
      throw new Error(remoteApply.message)
    }
  }
}

export async function resolveCrossHostSyncConflict(
  pair: CrossHostPairSyncState,
  relativePath: string,
  resolution: 'accept-remote' | 'keep-local',
  deps: CrossHostLiveSyncDeps = DEFAULT_CROSS_HOST_LIVE_SYNC_DEPS
): Promise<void> {
  const conflict = pair.pendingConflictsByPath.get(relativePath)
  if (!conflict) {
    return
  }
  const localSelector = `id:${pair.localWorktreeId}`
  if (resolution === 'accept-remote') {
    const writes =
      !conflict.remoteDeleted && conflict.remoteContentBase64 !== null
        ? [{ relativePath, contentBase64: conflict.remoteContentBase64 }]
        : []
    const deletes = conflict.remoteDeleted ? [relativePath] : []
    const res = await deps.callLocal('crossHostGitBundle.apply', {
      worktree: localSelector,
      fileDelta: { writes, deletes }
    })
    if (!res.ok) {
      throw new Error(res.error?.message ?? 'Failed applying remote conflict version locally')
    }
    if (conflict.remoteDeleted || !conflict.remoteSha256) {
      pair.baselineHashByPath.delete(relativePath)
    } else {
      pair.baselineHashByPath.set(relativePath, conflict.remoteSha256)
    }
  } else {
    const deltaCall = await deps.callLocal('crossHostGitBundle.delta', {
      worktree: localSelector,
      baselinePaths: [relativePath]
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostGitBundle.delta returns CrossHostGitDeltaResult.
    const delta = deltaCall.ok
      ? (deltaCall.result as CrossHostGitDeltaResult | undefined)
      : undefined
    const entry = delta?.entries.find((item) => item.relativePath === relativePath)
    if (entry?.contentBase64 !== undefined) {
      await applyPushDeltaToRemote(
        pair,
        [{ relativePath, contentBase64: entry.contentBase64 }],
        [],
        deps
      )
      pair.baselineHashByPath.set(relativePath, entry.sha256)
    } else if (delta?.deletedPaths.includes(relativePath)) {
      await applyPushDeltaToRemote(pair, [], [relativePath], deps)
      pair.baselineHashByPath.delete(relativePath)
    }
    pair.remoteStatCacheByPath.delete(relativePath)
  }
  pair.pendingConflictsByPath.delete(relativePath)
  pair.notifiedConflictSignatures.delete(relativePath)
}
