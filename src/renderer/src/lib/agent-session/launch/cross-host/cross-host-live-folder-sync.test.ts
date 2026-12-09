import { beforeEach, describe, expect, it } from 'vitest'
import type { CrossHostGitDeltaEntry } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  crossHostInlineSessionOwner,
  getCrossHostInlineSession,
  getCrossHostInlineSessionByTabId,
  registerCrossHostInlineSession,
  remapCrossHostMirroredFilePath,
  resetCrossHostInlineSessionsForTests,
  unregisterCrossHostInlineSession
} from './cross-host-inline-session-registry'
import {
  computeSha256HexFromBase64,
  getOrCreateCrossHostPairSyncState,
  resetCrossHostLiveSyncStateForTests,
  resolveCrossHostSyncConflict,
  runCrossHostPairLiveSyncTick,
  seedCrossHostPairBaseline,
  type CrossHostLiveSyncDeps
} from './cross-host-live-folder-sync-engine'

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

describe('cross-host-inline-session-registry & 3-way live folder sync', () => {
  beforeEach(() => {
    resetCrossHostInlineSessionsForTests()
    resetCrossHostLiveSyncStateForTests()
  })

  it('registers inline cross-host tabs inside a local worktree and remaps remote file links locally', () => {
    registerCrossHostInlineSession({
      sessionId: 'sess-inline-1',
      tabId: 'structured-agent-session-sess-inline-1',
      localWorktreeId: 'repo-local::/Users/dev/project',
      localWorktreePath: '/Users/dev/project',
      localRepoId: 'repo-local',
      remoteEnvironmentId: 'env-mini',
      remoteEnvironmentName: 'us-macmini',
      remoteExecutionHostId: 'runtime:env-mini',
      remoteWorktreeId: 'repo-remote::/Users/happy/orca/workspaces/project',
      remoteWorktreePath: '/Users/happy/orca/workspaces/project',
      remoteRepoId: 'repo-remote',
      createdAt: 100
    })

    expect(crossHostInlineSessionOwner('sess-inline-1')).toBe('runtime:env-mini')
    expect(
      getCrossHostInlineSessionByTabId('structured-agent-session-sess-inline-1')?.localWorktreeId
    ).toBe('repo-local::/Users/dev/project')
    expect(
      remapCrossHostMirroredFilePath(
        '/Users/happy/orca/workspaces/project/src/app.ts',
        '/Users/happy/orca/workspaces/project',
        '/Users/dev/project'
      )
    ).toBe('/Users/dev/project/src/app.ts')

    unregisterCrossHostInlineSession('sess-inline-1')
    expect(getCrossHostInlineSession('sess-inline-1')).toBeNull()
  })

  it('syncs local->remote and remote->local incrementally without echo loops and protects 3-way conflicts', async () => {
    const localDisk = new Map<string, string>([['shared.txt', 'v1']])
    const remoteDisk = new Map<string, { content: string; mtime: number }>([
      ['shared.txt', { content: 'v1', mtime: 10 }]
    ])
    let readChunkCalls = 0

    await seedCrossHostPairBaseline({
      localWorktreeId: 'wt-local',
      remoteEnvironmentId: 'env-mini',
      remoteWorktreeId: 'wt-remote',
      headSha: 'aaaa1111',
      initialWrites: [{ relativePath: 'shared.txt', contentBase64: b64('v1') }]
    })
    const pair = getOrCreateCrossHostPairSyncState({
      localWorktreeId: 'wt-local',
      remoteEnvironmentId: 'env-mini',
      remoteWorktreeId: 'wt-remote'
    })

    const deps: CrossHostLiveSyncDeps = {
      callLocal: async (method, rawParams) => {
        if (method === 'crossHostGitBundle.delta') {
          const params = rawParams as {
            knownHashes?: Record<string, string>
            baselinePaths?: string[]
          }
          const entries: CrossHostGitDeltaEntry[] = []
          const deletedPaths: string[] = []
          for (const [relPath, content] of localDisk.entries()) {
            const contentBase64 = b64(content)
            const sha256 = await computeSha256HexFromBase64(contentBase64)
            entries.push({
              relativePath: relPath,
              sha256,
              size: Buffer.byteLength(content),
              ...(params.knownHashes?.[relPath] === sha256 ? {} : { contentBase64 })
            })
          }
          for (const baseRel of params.baselinePaths ?? []) {
            if (!localDisk.has(baseRel)) {
              deletedPaths.push(baseRel)
            }
          }
          return {
            ok: true,
            result: { headSha: 'aaaa1111', branch: 'main', entries, deletedPaths }
          }
        }
        if (method === 'crossHostGitBundle.apply') {
          const params = rawParams as {
            fileDelta: {
              writes: { relativePath: string; contentBase64: string }[]
              deletes: string[]
            }
          }
          for (const del of params.fileDelta.deletes) {
            localDisk.delete(del)
          }
          for (const write of params.fileDelta.writes) {
            localDisk.set(
              write.relativePath,
              Buffer.from(write.contentBase64, 'base64').toString('utf8')
            )
          }
          return {
            ok: true,
            result: {
              appliedBundle: false,
              appliedWrites: params.fileDelta.writes.length,
              appliedDeletes: params.fileDelta.deletes.length,
              headSha: 'aaaa1111'
            }
          }
        }
        return { ok: false, error: { message: `unexpected ${method}` } }
      },
      callRemote: async <T>(_envId: string, method: string, rawParams?: unknown) => {
        if (method === 'git.status') {
          const entries = [...remoteDisk.keys()].map((path) => ({
            path,
            status: 'modified',
            area: 'unstaged'
          }))
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns GitStatusResult subset.
          return { ok: true as const, result: { head: 'aaaa1111', entries } as unknown as T }
        }
        if (method === 'files.stat') {
          const { relativePath } = rawParams as { relativePath: string }
          const item = remoteDisk.get(relativePath)
          if (!item) {
            return { ok: false as const, code: 'ENOENT', message: 'ENOENT' }
          }
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns statRuntimeFile result shape.
          return {
            ok: true as const,
            result: {
              size: Buffer.byteLength(item.content),
              mtime: item.mtime,
              isDirectory: false
            } as unknown as T
          }
        }
        if (method === 'files.readChunk') {
          readChunkCalls += 1
          const { relativePath } = rawParams as { relativePath: string }
          const item = remoteDisk.get(relativePath)
          if (!item) {
            return { ok: false as const, message: 'ENOENT' }
          }
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns FileReadChunk reply.
          return {
            ok: true as const,
            result: {
              contentBase64: b64(item.content),
              bytesRead: Buffer.byteLength(item.content),
              eof: true
            } as unknown as T
          }
        }
        if (method === 'crossHostGitBundle.apply') {
          return { ok: false as const, code: 'method_not_found', message: 'method_not_found' }
        }
        if (method === 'files.delete') {
          const { relativePath } = rawParams as { relativePath: string }
          remoteDisk.delete(relativePath)
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns ok payload.
          return { ok: true as const, result: { ok: true } as unknown as T }
        }
        if (method === 'files.writeBase64') {
          const { relativePath, contentBase64 } = rawParams as {
            relativePath: string
            contentBase64: string
          }
          remoteDisk.set(relativePath, {
            content: Buffer.from(contentBase64, 'base64').toString('utf8'),
            mtime: Date.now()
          })
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns ok payload.
          return { ok: true as const, result: { ok: true } as unknown as T }
        }
        return { ok: false as const, message: `unexpected remote ${method}` }
      }
    }

    // 1. Local creates a file and Claude creates a different file -> bidirectional sync in 1 tick!
    localDisk.set('from-local.txt', 'hello from mbp')
    remoteDisk.set('from-claude.txt', { content: 'hello from claude', mtime: 20 })

    const tick1 = await runCrossHostPairLiveSyncTick(pair, deps)
    expect(tick1.pushedWrites).toBe(1)
    expect(tick1.pulledWrites).toBe(1)
    expect(tick1.conflicts).toHaveLength(0)
    expect(remoteDisk.get('from-local.txt')?.content).toBe('hello from mbp')
    expect(localDisk.get('from-claude.txt')).toBe('hello from claude')

    // 2. Idle tick immediately after -> 0 pushes, 0 pulls (no echo loop!), and subsequent idle tick uses stat cache!
    const tick2 = await runCrossHostPairLiveSyncTick(pair, deps)
    expect(tick2).toEqual({
      pushedWrites: 0,
      pushedDeletes: 0,
      pulledWrites: 0,
      pulledDeletes: 0,
      conflicts: []
    })
    const readsBeforeIdle = readChunkCalls
    const tick3 = await runCrossHostPairLiveSyncTick(pair, deps)
    expect(tick3.pushedWrites + tick3.pulledWrites).toBe(0)
    expect(readChunkCalls).toBe(readsBeforeIdle)

    // 3. True concurrent 3-way conflict -> preserves local file untouched until explicitly resolved!
    localDisk.set('shared.txt', 'local-edit-v2')
    remoteDisk.set('shared.txt', { content: 'claude-edit-v2', mtime: 50 })
    const conflictTick = await runCrossHostPairLiveSyncTick(pair, deps)
    expect(conflictTick.conflicts).toHaveLength(1)
    expect(conflictTick.conflicts[0]?.relativePath).toBe('shared.txt')
    expect(localDisk.get('shared.txt')).toBe('local-edit-v2')
    expect(remoteDisk.get('shared.txt')?.content).toBe('claude-edit-v2')

    await resolveCrossHostSyncConflict(pair, 'shared.txt', 'accept-remote', deps)
    expect(localDisk.get('shared.txt')).toBe('claude-edit-v2')
  })
})
