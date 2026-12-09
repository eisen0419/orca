import { toast } from 'sonner'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import type {
  CrossHostGitBundleApplyResult,
  CrossHostGitBundleSnapshotResult,
  CrossHostGitFileWrite
} from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import type { GitStatusResult } from '../../../../../../shared/git/status/git-status-types'
import { decodeBase64Bytes, encodeBase64Bytes } from '@/lib/base64-bytes'
import { activateAndRevealWorktreeWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store/index'
import { callRemoteRuntime } from './launch-cross-host-coordinator'
import {
  isExcludedClientCrossHostPath,
  resolvePairedLocalWorktreeForRemote
} from './sync-cross-host-workspace-matching'

export { isExcludedClientCrossHostPath, resolvePairedLocalWorktreeForRemote }

const CHUNK_READ_BYTES = 512 * 1024

async function readRemoteFileBase64ViaChunks(
  environmentId: string,
  remoteWorktreeSelector: string,
  relativePath: string
): Promise<string> {
  const chunks: Uint8Array[] = []
  let offset = 0
  let total = 0
  for (;;) {
    const res = await callRemoteRuntime<{
      contentBase64: string
      bytesRead: number
      eof: boolean
    }>(environmentId, 'files.readChunk', {
      worktree: remoteWorktreeSelector,
      relativePath,
      offset,
      length: CHUNK_READ_BYTES
    })
    if (!res.ok) {
      throw new Error(res.message)
    }
    if (res.result.contentBase64) {
      const bytes = decodeBase64Bytes(res.result.contentBase64)
      chunks.push(bytes)
      total += bytes.byteLength
    }
    if (res.result.eof || res.result.bytesRead <= 0) {
      break
    }
    offset += res.result.bytesRead
  }
  const merged = new Uint8Array(total)
  let cursor = 0
  for (const part of chunks) {
    merged.set(part, cursor)
    cursor += part.byteLength
  }
  return encodeBase64Bytes(merged)
}

async function pullRemoteChangesViaStockRpcFallback(
  remoteEnvironmentId: string,
  remoteWorktreeSelector: string,
  localWorktreeId: string
): Promise<{ syncedCount: number; stagedCount: number }> {
  const localWorktreeSelector = `id:${localWorktreeId}`
  const localStatusCall = await window.api.runtime.call({
    method: 'git.status',
    params: { worktree: localWorktreeSelector }
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: git.status returns GitStatusResult object when ok is true.
  const localHead = localStatusCall.ok
    ? ((localStatusCall.result as GitStatusResult | null)?.head ?? null)
    : null

  const remoteStatusRes = await callRemoteRuntime<GitStatusResult>(
    remoteEnvironmentId,
    'git.status',
    { worktree: remoteWorktreeSelector }
  )
  if (!remoteStatusRes.ok) {
    throw new Error(remoteStatusRes.message)
  }

  const writePaths = new Set<string>()
  const deletePaths = new Set<string>()
  const stagedPaths = new Set<string>()

  for (const entry of remoteStatusRes.result.entries ?? []) {
    if (isExcludedClientCrossHostPath(entry.path)) {
      continue
    }
    if (
      entry.oldPath &&
      !isExcludedClientCrossHostPath(entry.oldPath) &&
      entry.status === 'renamed'
    ) {
      deletePaths.add(entry.oldPath)
    }
    if (entry.area === 'staged') {
      stagedPaths.add(entry.path)
    }
    if (entry.status === 'deleted') {
      deletePaths.add(entry.path)
    } else {
      writePaths.add(entry.path)
    }
  }

  if (localHead && remoteStatusRes.result.head && localHead !== remoteStatusRes.result.head) {
    type CompareItem = { path: string; status?: string; oldPath?: string }
    const compareRes = await callRemoteRuntime<{
      entries?: CompareItem[]
      files?: CompareItem[]
    }>(remoteEnvironmentId, 'git.branchCompare', {
      worktree: remoteWorktreeSelector,
      baseRef: localHead
    })
    if (compareRes.ok) {
      const diffItems = compareRes.result.entries ?? compareRes.result.files ?? []
      for (const file of diffItems) {
        if (isExcludedClientCrossHostPath(file.path)) {
          continue
        }
        if (file.oldPath && !isExcludedClientCrossHostPath(file.oldPath)) {
          deletePaths.add(file.oldPath)
        }
        if (file.status === 'deleted' || file.status === 'D') {
          if (!writePaths.has(file.path)) {
            deletePaths.add(file.path)
          }
        } else if (!deletePaths.has(file.path)) {
          writePaths.add(file.path)
        }
      }
    }
  }

  const writes: CrossHostGitFileWrite[] = []
  for (const relPath of writePaths) {
    const contentBase64 = await readRemoteFileBase64ViaChunks(
      remoteEnvironmentId,
      remoteWorktreeSelector,
      relPath
    )
    writes.push({ relativePath: relPath, contentBase64 })
  }

  const applyCall = await window.api.runtime.call({
    method: 'crossHostGitBundle.apply',
    params: {
      worktree: localWorktreeSelector,
      fileDelta: { writes, deletes: [...deletePaths] },
      stagedPaths: [...stagedPaths]
    }
  })
  if (!applyCall.ok) {
    throw new Error(applyCall.error?.message ?? 'Failed applying remote changes locally')
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostGitBundle.apply returns CrossHostGitBundleApplyResult.
  const applied = applyCall.result as CrossHostGitBundleApplyResult
  return {
    syncedCount: applied.appliedWrites + applied.appliedDeletes,
    stagedCount: applied.appliedStagedPaths ?? 0
  }
}

export async function syncRemoteWorkspaceToLocal(args: {
  remoteEnvironmentId: string
  remoteEnvironmentName?: string
  remoteWorktreeId: string
  localWorktreeId?: string
  revealLocal?: boolean
  silentToast?: boolean
}): Promise<{ localWorktreeId: string; syncedCount: number; stagedCount: number }> {
  const state = useAppStore.getState()
  const hostName =
    args.remoteEnvironmentName ??
    state.runtimeEnvironments.find((env) => env.id === args.remoteEnvironmentId)?.name ??
    'remote host'
  const paired = args.localWorktreeId
    ? {
        localWorktreeId: args.localWorktreeId,
        localWorktreeDisplayName: 'local workspace',
        localRepoDisplayName: 'repository'
      }
    : resolvePairedLocalWorktreeForRemote(state, args.remoteEnvironmentId, args.remoteWorktreeId)

  if (!paired) {
    throw new Error(`No matching local repository/worktree found for this ${hostName} workspace.`)
  }

  const toastId = args.silentToast
    ? undefined
    : toast.loading(`Pulling changes from ${hostName} to local workspace…`)

  try {
    const remoteSelector = `id:${args.remoteWorktreeId}`
    const snapshotRes = await callRemoteRuntime<CrossHostGitBundleSnapshotResult>(
      args.remoteEnvironmentId,
      'crossHostGitBundle.snapshot',
      { worktree: remoteSelector }
    )

    let syncedCount = 0
    let stagedCount = 0

    if (snapshotRes.ok) {
      const snap = snapshotRes.result
      const applyRes = await window.api.runtime.call({
        method: 'crossHostGitBundle.apply',
        params: {
          worktree: `id:${paired.localWorktreeId}`,
          bundleBase64: snap.bundleBase64,
          branch: snap.branch,
          headSha: snap.headSha,
          fileDelta: snap.fileDelta,
          ...(snap.stagedPaths ? { stagedPaths: snap.stagedPaths } : {})
        }
      })
      if (!applyRes.ok) {
        throw new Error(applyRes.error?.message ?? 'Failed applying remote git snapshot locally')
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostGitBundle.apply returns CrossHostGitBundleApplyResult.
      const applied = applyRes.result as CrossHostGitBundleApplyResult
      syncedCount = applied.appliedWrites + applied.appliedDeletes
      stagedCount = applied.appliedStagedPaths ?? 0
    } else if (snapshotRes.code === 'method_not_found') {
      const fallback = await pullRemoteChangesViaStockRpcFallback(
        args.remoteEnvironmentId,
        remoteSelector,
        paired.localWorktreeId
      )
      syncedCount = fallback.syncedCount
      stagedCount = fallback.stagedCount
    } else {
      throw new Error(snapshotRes.message)
    }

    if (args.revealLocal) {
      activateAndRevealWorktreeWithOutcome(paired.localWorktreeId, {
        providesInitialSurface: false,
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        runtimeEnvironmentId: null
      })
    }

    if (!args.silentToast) {
      const detail =
        syncedCount === 0
          ? `Local workspace is already up to date with ${hostName}`
          : `Synced ${syncedCount} ${syncedCount === 1 ? 'file' : 'files'}${stagedCount > 0 ? ` (${stagedCount} staged)` : ''} from ${hostName}`
      toast.success(detail, { id: toastId })
    }

    return { localWorktreeId: paired.localWorktreeId, syncedCount, stagedCount }
  } catch (error) {
    if (!args.silentToast) {
      toast.error(`Couldn't sync changes from ${hostName}`, {
        id: toastId,
        description: error instanceof Error ? error.message : 'Reverse sync failed'
      })
    }
    throw error
  }
}
