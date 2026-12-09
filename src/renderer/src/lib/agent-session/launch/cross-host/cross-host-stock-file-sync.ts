import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import type { CrossHostGitFileDelta } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import type { RpcMethodName } from '../../../../../../shared/rpc-contract/rpc-params-catalog.generated'
import {
  buildManagedClaudeLocalCoordinatorDoc,
  sanitizeCrossHostSlug,
  type RemoteRepoCandidate
} from './cross-host-coordinator-matching'

export type CrossHostRemoteRpcMethod =
  | RpcMethodName
  | 'crossHostGitBundle.snapshot'
  | 'crossHostGitBundle.apply'
  | 'crossHostGitBundle.delta'
  | 'crossHostPairing.syncClientEndpoint'

export type RemoteRpcCallFn = <T>(
  environmentId: string,
  method: CrossHostRemoteRpcMethod,
  params?: unknown,
  timeoutMs?: number
) => Promise<{ ok: true; result: T } | { ok: false; code?: string; message: string }>

export async function callRemoteRuntime<T>(
  environmentId: string,
  method: CrossHostRemoteRpcMethod,
  params?: unknown,
  timeoutMs = 30_000
): Promise<{ ok: true; result: T } | { ok: false; code?: string; message: string }> {
  const response = await window.api.runtimeEnvironments.call({
    selector: environmentId,
    method,
    ...(params !== undefined ? { params } : {}),
    timeoutMs,
    wake: true
  })
  if (!response.ok) {
    return {
      ok: false,
      code: response.error?.code,
      message: response.error?.message ?? `Remote RPC ${method} failed`
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: runtimeEnvironments.call returns untyped unknown result over IPC; callers specify the RPC reply contract T and guard nullable fields.
  return { ok: true, result: response.result as T }
}

// 384 KiB of raw bytes = 524,288 base64 characters (divisible by 4 so every slice is valid padded/unpadded base64).
const BASE64_CHUNK_CHARS = 512 * 1024

export function splitBase64IntoValidChunks(
  contentBase64: string,
  maxChars = BASE64_CHUNK_CHARS
): string[] {
  const alignedMax = Math.max(4, maxChars - (maxChars % 4))
  if (contentBase64.length <= alignedMax) {
    return [contentBase64]
  }
  const chunks: string[] = []
  for (let offset = 0; offset < contentBase64.length; offset += alignedMax) {
    chunks.push(contentBase64.slice(offset, offset + alignedMax))
  }
  return chunks
}

/**
 * Applies a cross-host file delta against a stock Orca runtime server that does not yet implement
 * `crossHostGitBundle.apply`. Because stock `files.writeBase64` uses exclusive open (`wx`), each
 * target path is cleared via `files.delete` (`rm({ force: true })`) before writing base64 chunks.
 */
export async function applyFileDeltaViaStockRemoteRpc(args: {
  targetEnvironmentId: string
  remoteWorktreeSelector: string
  fileDelta: CrossHostGitFileDelta
  callRemote: RemoteRpcCallFn
}): Promise<number> {
  const { targetEnvironmentId, remoteWorktreeSelector, fileDelta, callRemote } = args
  let syncedCount = 0

  for (const deletedPath of fileDelta.deletes) {
    const deleteRes = await callRemote(targetEnvironmentId, 'files.delete', {
      worktree: remoteWorktreeSelector,
      relativePath: deletedPath,
      expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID
    })
    if (!deleteRes.ok) {
      throw new Error(deleteRes.message)
    }
    syncedCount += 1
  }

  for (const writeEntry of fileDelta.writes) {
    // Stock `files.delete` runs `rm(..., { force: true })`, preventing `EEXIST` on `files.writeBase64` (`wx`).
    const preDeleteRes = await callRemote(targetEnvironmentId, 'files.delete', {
      worktree: remoteWorktreeSelector,
      relativePath: writeEntry.relativePath,
      expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID
    })
    if (!preDeleteRes.ok) {
      throw new Error(preDeleteRes.message)
    }

    const chunks = splitBase64IntoValidChunks(writeEntry.contentBase64)
    const firstRes = await callRemote(targetEnvironmentId, 'files.writeBase64', {
      worktree: remoteWorktreeSelector,
      relativePath: writeEntry.relativePath,
      contentBase64: chunks[0] ?? '',
      expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID
    })
    if (!firstRes.ok) {
      throw new Error(firstRes.message)
    }

    for (let index = 1; index < chunks.length; index += 1) {
      const appendRes = await callRemote(targetEnvironmentId, 'files.writeBase64Chunk', {
        worktree: remoteWorktreeSelector,
        relativePath: writeEntry.relativePath,
        contentBase64: chunks[index],
        append: true,
        expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID
      })
      if (!appendRes.ok) {
        throw new Error(appendRes.message)
      }
    }

    syncedCount += 1
  }

  return syncedCount
}

export async function syncManagedClaudeLocalCoordinatorDoc(args: {
  targetEnvironmentId: string
  remoteWorktreeSelector: string
  context: Parameters<typeof buildManagedClaudeLocalCoordinatorDoc>[1]
  callRemote: RemoteRpcCallFn
}): Promise<void> {
  const existingClaudeLocal = await args.callRemote<{ content?: string }>(
    args.targetEnvironmentId,
    'files.read',
    { worktree: args.remoteWorktreeSelector, relativePath: 'CLAUDE.local.md' }
  )
  const updatedDoc = buildManagedClaudeLocalCoordinatorDoc(
    existingClaudeLocal.ok ? existingClaudeLocal.result?.content : null,
    args.context
  )
  const writeRes = await args.callRemote(args.targetEnvironmentId, 'files.write', {
    worktree: args.remoteWorktreeSelector,
    relativePath: 'CLAUDE.local.md',
    content: updatedDoc,
    expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID
  })
  if (!writeRes.ok) {
    throw new Error(writeRes.message)
  }
}

export async function provisionScratchRemoteRepository(args: {
  targetEnvironmentId: string
  repoDisplayName: string
  localRepoId: string
  callRemote: RemoteRpcCallFn
}): Promise<{ repo: RemoteRepoCandidate; createdFresh: boolean }> {
  const parentRes = await args.callRemote<{ parentPath: string }>(
    args.targetEnvironmentId,
    'repo.defaultCreateParent'
  )
  if (!parentRes.ok || !parentRes.result.parentPath) {
    throw new Error(parentRes.ok ? 'Remote project parent unavailable' : parentRes.message)
  }
  const parentPath = parentRes.result.parentPath.replace(/[\\/]+$/, '')
  const baseName = sanitizeCrossHostSlug(args.repoDisplayName)

  type RepoCreateReply = { repo: RemoteRepoCandidate } | { error: string; errorCode?: string }
  const firstCreate = await args.callRemote<RepoCreateReply>(
    args.targetEnvironmentId,
    'repo.create',
    {
      parentPath,
      name: baseName,
      kind: 'git'
    },
    60_000
  )
  if (!firstCreate.ok) {
    throw new Error(firstCreate.message)
  }
  if ('repo' in firstCreate.result && firstCreate.result.repo) {
    return { repo: firstCreate.result.repo, createdFresh: true }
  }

  const sep = parentPath.includes('\\') ? '\\' : '/'
  const existingCandidatePath = `${parentPath}${sep}${baseName}`
  const adoptRes = await args.callRemote<{ repo: RemoteRepoCandidate }>(
    args.targetEnvironmentId,
    'repo.add',
    {
      path: existingCandidatePath,
      kind: 'git',
      displayName: args.repoDisplayName
    },
    30_000
  )
  if (adoptRes.ok && adoptRes.result.repo) {
    return { repo: adoptRes.result.repo, createdFresh: false }
  }

  const shortSuffix = sanitizeCrossHostSlug(args.localRepoId.slice(0, 8))
  const disambiguatedName = `${baseName}-${shortSuffix}`
  const fallbackCreate = await args.callRemote<RepoCreateReply>(
    args.targetEnvironmentId,
    'repo.create',
    {
      parentPath,
      name: disambiguatedName,
      kind: 'git'
    },
    60_000
  )
  if (!fallbackCreate.ok) {
    throw new Error(fallbackCreate.message)
  }
  if ('repo' in fallbackCreate.result && fallbackCreate.result.repo) {
    return { repo: fallbackCreate.result.repo, createdFresh: true }
  }
  throw new Error(
    'error' in fallbackCreate.result
      ? fallbackCreate.result.error
      : `Could not create project "${args.repoDisplayName}" on remote server`
  )
}
