import type { CrossHostGitFileWrite } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import { decodeBase64Bytes, encodeBase64Bytes } from '@/lib/base64-bytes'
import { callRemoteRuntime, type RemoteRpcCallFn } from './cross-host-stock-file-sync'
import { isExcludedClientCrossHostPath } from './sync-cross-host-workspace-matching'

const CHUNK_READ_BYTES = 512 * 1024

export type CrossHostSyncConflict = {
  relativePath: string
  localSha256: string | null
  remoteSha256: string | null
  remoteContentBase64: string | null
  remoteDeleted: boolean
}

export type CrossHostLiveSyncTickResult = {
  pushedWrites: number
  pushedDeletes: number
  pulledWrites: number
  pulledDeletes: number
  conflicts: CrossHostSyncConflict[]
}

export type CrossHostLiveSyncDeps = {
  callLocal: (
    method: string,
    params: unknown
  ) => Promise<{ ok: boolean; result?: unknown; error?: { message?: string } }>
  callRemote: RemoteRpcCallFn
}

export type RemoteStatCacheEntry = {
  mtime: number
  size: number
  sha256: string
}

export type CrossHostPairSyncState = {
  pairKey: string
  localWorktreeId: string
  remoteEnvironmentId: string
  remoteWorktreeId: string
  baselineHashByPath: Map<string, string>
  remoteStatCacheByPath: Map<string, RemoteStatCacheEntry>
  lastSyncedLocalHeadSha: string | null
  lastSyncedRemoteHeadSha: string | null
  pendingConflictsByPath: Map<string, CrossHostSyncConflict>
  notifiedConflictSignatures: Map<string, string>
  inFlight: Promise<CrossHostLiveSyncTickResult> | null
}

const pairStates = new Map<string, CrossHostPairSyncState>()

export const DEFAULT_CROSS_HOST_LIVE_SYNC_DEPS: CrossHostLiveSyncDeps = {
  callLocal: (method, params) => window.api.runtime.call({ method, params }),
  callRemote: callRemoteRuntime
}

export function buildCrossHostPairKey(
  localWorktreeId: string,
  remoteEnvironmentId: string,
  remoteWorktreeId: string
): string {
  return `${localWorktreeId}::${remoteEnvironmentId}::${remoteWorktreeId}`
}

export function getOrCreateCrossHostPairSyncState(args: {
  localWorktreeId: string
  remoteEnvironmentId: string
  remoteWorktreeId: string
}): CrossHostPairSyncState {
  const pairKey = buildCrossHostPairKey(
    args.localWorktreeId,
    args.remoteEnvironmentId,
    args.remoteWorktreeId
  )
  const existing = pairStates.get(pairKey)
  if (existing) {
    return existing
  }
  const created: CrossHostPairSyncState = {
    pairKey,
    localWorktreeId: args.localWorktreeId,
    remoteEnvironmentId: args.remoteEnvironmentId,
    remoteWorktreeId: args.remoteWorktreeId,
    baselineHashByPath: new Map(),
    remoteStatCacheByPath: new Map(),
    lastSyncedLocalHeadSha: null,
    lastSyncedRemoteHeadSha: null,
    pendingConflictsByPath: new Map(),
    notifiedConflictSignatures: new Map(),
    inFlight: null
  }
  pairStates.set(pairKey, created)
  return created
}

export function resetCrossHostLiveSyncStateForTests(): void {
  pairStates.clear()
}

export async function computeSha256HexFromBase64(contentBase64: string): Promise<string> {
  const bytes = decodeBase64Bytes(contentBase64)
  const subtle = globalThis.crypto?.subtle
  if (subtle) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const digest = await subtle.digest('SHA-256', copy)
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  }
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readRemoteFileBase64ForSync(
  callRemote: RemoteRpcCallFn,
  environmentId: string,
  remoteWorktreeSelector: string,
  relativePath: string
): Promise<string> {
  const chunks: Uint8Array[] = []
  let offset = 0
  let total = 0
  for (;;) {
    const res = await callRemote<{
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

export async function seedCrossHostPairBaseline(args: {
  localWorktreeId: string
  remoteEnvironmentId: string
  remoteWorktreeId: string
  headSha: string | null
  initialWrites: readonly CrossHostGitFileWrite[]
}): Promise<void> {
  const state = getOrCreateCrossHostPairSyncState(args)
  state.baselineHashByPath.clear()
  state.remoteStatCacheByPath.clear()
  state.pendingConflictsByPath.clear()
  state.notifiedConflictSignatures.clear()
  state.lastSyncedLocalHeadSha = args.headSha
  state.lastSyncedRemoteHeadSha = args.headSha
  for (const write of args.initialWrites) {
    if (isExcludedClientCrossHostPath(write.relativePath)) {
      continue
    }
    const sha256 = await computeSha256HexFromBase64(write.contentBase64)
    state.baselineHashByPath.set(write.relativePath, sha256)
  }
}
