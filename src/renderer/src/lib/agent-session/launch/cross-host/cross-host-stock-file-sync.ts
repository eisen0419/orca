import type { CrossHostGitFileDelta } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import type { RpcMethodName } from '../../../../../../shared/rpc-contract/rpc-params-catalog.generated'

export type CrossHostRemoteRpcMethod =
  | RpcMethodName
  | 'crossHostGitBundle.snapshot'
  | 'crossHostGitBundle.apply'

export type RemoteRpcCallFn = <T>(
  environmentId: string,
  method: CrossHostRemoteRpcMethod,
  params?: unknown,
  timeoutMs?: number
) => Promise<{ ok: true; result: T } | { ok: false; code?: string; message: string }>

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
    await callRemote(targetEnvironmentId, 'files.delete', {
      worktree: remoteWorktreeSelector,
      relativePath: deletedPath
    })
    syncedCount += 1
  }

  for (const writeEntry of fileDelta.writes) {
    // Stock `files.delete` runs `rm(..., { force: true })`, preventing `EEXIST` on `files.writeBase64` (`wx`).
    const preDeleteRes = await callRemote(targetEnvironmentId, 'files.delete', {
      worktree: remoteWorktreeSelector,
      relativePath: writeEntry.relativePath
    })
    if (!preDeleteRes.ok) {
      throw new Error(preDeleteRes.message)
    }

    const chunks = splitBase64IntoValidChunks(writeEntry.contentBase64)
    const firstRes = await callRemote(targetEnvironmentId, 'files.writeBase64', {
      worktree: remoteWorktreeSelector,
      relativePath: writeEntry.relativePath,
      contentBase64: chunks[0] ?? ''
    })
    if (!firstRes.ok) {
      throw new Error(firstRes.message)
    }

    for (let index = 1; index < chunks.length; index += 1) {
      const appendRes = await callRemote(targetEnvironmentId, 'files.writeBase64Chunk', {
        worktree: remoteWorktreeSelector,
        relativePath: writeEntry.relativePath,
        contentBase64: chunks[index],
        append: true
      })
      if (!appendRes.ok) {
        throw new Error(appendRes.message)
      }
    }

    syncedCount += 1
  }

  return syncedCount
}
