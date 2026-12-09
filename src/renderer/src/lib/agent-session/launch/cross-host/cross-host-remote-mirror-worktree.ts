import { toast } from 'sonner'
import type { CrossHostGitBundleSnapshotResult } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  matchRemoteRepository,
  matchRemoteWorktree,
  sanitizeCrossHostSlug,
  type RemoteRepoCandidate,
  type RemoteWorktreeCandidate
} from './cross-host-coordinator-matching'
import { callRemoteRuntime, provisionScratchRemoteRepository } from './cross-host-stock-file-sync'

export async function ensureRemoteMirrorWorktree(args: {
  targetEnvironmentId: string
  targetEnvironmentName: string
  canonicalKey: string | null
  remoteUrl: string | null
  repoDisplayName: string
  snapshot: CrossHostGitBundleSnapshotResult
  toastId: string | number
}): Promise<{
  remoteRepo: RemoteRepoCandidate
  remoteWorktree: RemoteWorktreeCandidate
  createdFreshRemoteRepo: boolean
}> {
  const repoListRes = await callRemoteRuntime<{ repos?: RemoteRepoCandidate[] }>(
    args.targetEnvironmentId,
    'repo.list',
    {}
  )
  if (!repoListRes.ok) {
    throw new Error(repoListRes.message)
  }
  let remoteRepo = matchRemoteRepository(repoListRes.result.repos ?? [], {
    canonicalKey: args.canonicalKey,
    repoDisplayName: args.repoDisplayName
  })
  let createdFreshRemoteRepo = false

  if (!remoteRepo && args.remoteUrl) {
    toast.loading(`Cloning ${args.repoDisplayName} on ${args.targetEnvironmentName}…`, {
      id: args.toastId
    })
    const parentRes = await callRemoteRuntime<{ parentPath: string }>(
      args.targetEnvironmentId,
      'repo.defaultCreateParent'
    )
    if (!parentRes.ok || !parentRes.result.parentPath) {
      throw new Error(parentRes.ok ? 'Remote project parent unavailable' : parentRes.message)
    }
    const cloneRes = await callRemoteRuntime<{ repo: RemoteRepoCandidate }>(
      args.targetEnvironmentId,
      'repo.clone',
      {
        url: args.remoteUrl,
        destination: parentRes.result.parentPath,
        folderName: sanitizeCrossHostSlug(args.repoDisplayName)
      },
      120_000
    )
    if (!cloneRes.ok) {
      throw new Error(cloneRes.message)
    }
    remoteRepo = cloneRes.result.repo
  }

  if (!remoteRepo) {
    toast.loading(`Creating ${args.repoDisplayName} on ${args.targetEnvironmentName}…`, {
      id: args.toastId
    })
    const provisioned = await provisionScratchRemoteRepository({
      targetEnvironmentId: args.targetEnvironmentId,
      repoDisplayName: args.repoDisplayName,
      localRepoId: args.snapshot.repoId,
      callRemote: callRemoteRuntime
    })
    remoteRepo = provisioned.repo
    createdFreshRemoteRepo = provisioned.createdFresh
  }

  const worktreeListRes = await callRemoteRuntime<{ worktrees?: RemoteWorktreeCandidate[] }>(
    args.targetEnvironmentId,
    'worktree.list',
    { repo: `id:${remoteRepo.id}` }
  )
  if (!worktreeListRes.ok) {
    throw new Error(worktreeListRes.message)
  }
  let remoteWorktree = matchRemoteWorktree(
    worktreeListRes.result.worktrees ?? [],
    remoteRepo.path,
    args.snapshot
  )
  if (!remoteWorktree) {
    const createRes = await callRemoteRuntime<{ worktree: RemoteWorktreeCandidate }>(
      args.targetEnvironmentId,
      'worktree.create',
      {
        repo: `id:${remoteRepo.id}`,
        name: sanitizeCrossHostSlug(args.snapshot.worktreeDisplayName),
        displayName: args.snapshot.worktreeDisplayName,
        displayNameKind: 'user',
        runHooks: false,
        activate: false
      },
      60_000
    )
    if (!createRes.ok) {
      throw new Error(createRes.message)
    }
    remoteWorktree = createRes.result.worktree
  }
  return { remoteRepo, remoteWorktree, createdFreshRemoteRepo }
}
