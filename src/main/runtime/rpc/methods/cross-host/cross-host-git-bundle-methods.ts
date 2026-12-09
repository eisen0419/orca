import { basename } from 'node:path'
import {
  CrossHostGitBundleApplyParams,
  CrossHostGitBundleSnapshotParams,
  type CrossHostGitBundleSnapshotResult
} from '../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  applyCrossHostGitSnapshot,
  createCrossHostGitSnapshot
} from '../../../../cross-host-coordinator/cross-host-git-bundle'
import { defineMethod, notShared } from '../../core'

export const CROSS_HOST_GIT_BUNDLE_METHODS = [
  defineMethod({
    name: 'crossHostGitBundle.snapshot',
    ...notShared('workspace'),
    params: CrossHostGitBundleSnapshotParams,
    handler: async (params, { runtime }): Promise<CrossHostGitBundleSnapshotResult> => {
      const worktree = await runtime.showManagedWorktree(params.worktree, undefined, {
        matchFolders: true
      })
      const snapshot = await createCrossHostGitSnapshot(
        worktree.path,
        params.maxBytes ? { maxBytes: params.maxBytes } : undefined
      )
      const repoFromKey = snapshot.canonicalKey?.split('/').pop()
      const repoDisplayName = repoFromKey || basename(worktree.path) || 'workspace'
      return {
        worktreeId: worktree.id,
        worktreePath: worktree.path,
        worktreeDisplayName: worktree.displayName || basename(worktree.path),
        isMainWorktree: worktree.isMainWorktree === true,
        repoId: worktree.repoId,
        repoDisplayName,
        ...snapshot
      }
    }
  }),
  defineMethod({
    name: 'crossHostGitBundle.apply',
    ...notShared('workspace'),
    params: CrossHostGitBundleApplyParams,
    handler: async (params, { runtime }) => {
      const worktree = await runtime.showManagedWorktree(params.worktree, undefined, {
        matchFolders: true
      })
      return applyCrossHostGitSnapshot(worktree.path, {
        bundleBase64: params.bundleBase64,
        branch: params.branch,
        headSha: params.headSha,
        fileDelta: params.fileDelta,
        stagedPaths: params.stagedPaths,
        allowDivergedTarget: params.allowDivergedTarget
      })
    }
  })
]
