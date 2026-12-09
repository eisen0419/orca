import { describe, expect, it } from 'vitest'
import { RPC_PARAMS_BY_METHOD } from '../../../../../../shared/rpc-contract/rpc-params-catalog.generated'
import {
  applyFileDeltaViaStockRemoteRpc,
  splitBase64IntoValidChunks,
  syncManagedClaudeLocalCoordinatorDoc,
  type RemoteRpcCallFn
} from './cross-host-stock-file-sync'
import {
  buildManagedClaudeLocalCoordinatorDoc,
  COORDINATOR_DOC_END,
  COORDINATOR_DOC_START,
  matchRemoteRepository,
  matchRemoteWorktree,
  provisionScratchRemoteRepository,
  sanitizeCrossHostSlug
} from './launch-cross-host-coordinator'

describe('launch-cross-host-coordinator', () => {
  it('matches remote repositories by canonicalKey first and displayName second', () => {
    const repos = [
      {
        id: 'repo-1',
        path: '/remote/orca',
        displayName: 'orca-upstream',
        gitRemoteIdentity: { canonicalKey: 'github.com/stablyai/orca' }
      },
      {
        id: 'repo-2',
        path: '/remote/test',
        displayName: 'test',
        gitRemoteIdentity: null
      }
    ]

    expect(
      matchRemoteRepository(repos, {
        canonicalKey: 'GITHUB.COM/stablyai/orca',
        repoDisplayName: 'my-local-orca-fork'
      })?.id
    ).toBe('repo-1')

    expect(
      matchRemoteRepository(repos, {
        canonicalKey: null,
        repoDisplayName: 'Test'
      })?.id
    ).toBe('repo-2')
  })

  it('matches main worktree vs named child worktree accurately', () => {
    const worktrees = [
      {
        id: 'wt-main',
        repoId: 'repo-2',
        path: '/remote/projects/test',
        displayName: 'test',
        branch: 'main',
        isMainWorktree: true
      },
      {
        id: 'wt-feature',
        repoId: 'repo-2',
        path: '/remote/workspaces/test/goldeye',
        displayName: 'goldeye',
        branch: 'eisen/goldeye',
        isMainWorktree: false
      }
    ]

    expect(
      matchRemoteWorktree(worktrees, '/remote/projects/test', {
        isMainWorktree: true,
        worktreeDisplayName: 'test',
        worktreePath: '/local/projects/test',
        branch: 'main'
      })?.id
    ).toBe('wt-main')

    expect(
      matchRemoteWorktree(worktrees, '/remote/projects/test', {
        isMainWorktree: false,
        worktreeDisplayName: 'goldeye',
        worktreePath: '/local/workspaces/test/goldeye',
        branch: 'eisen/goldeye'
      })?.id
    ).toBe('wt-feature')
  })

  it('upserts the managed coordinator section in CLAUDE.local.md while preserving user notes', () => {
    const initial = '# Personal Notes\n\nKeep answers concise.\n'
    const firstPass = buildManagedClaudeLocalCoordinatorDoc(initial, {
      remoteServerName: 'us-macmini',
      localMachineName: 'EisenMacProBot',
      localRuntimeId: 'rt-1',
      localRepoId: 'repo-local-1',
      localRepoName: 'test',
      localWorktreePath: '/local/workspaces/test/goldeye',
      localBranch: 'goldeye'
    })

    expect(firstPass).toContain('# Personal Notes')
    expect(firstPass).toContain(COORDINATOR_DOC_START)
    expect(firstPass).toContain('--repo id:repo-local-1')
    expect(firstPass).toContain(COORDINATOR_DOC_END)

    const secondPass = buildManagedClaudeLocalCoordinatorDoc(firstPass, {
      remoteServerName: 'us-macmini',
      localMachineName: 'EisenMacProBot',
      localRuntimeId: 'rt-1',
      localRepoId: 'repo-local-2',
      localRepoName: 'codex',
      localWorktreePath: '/local/projects/codex',
      localBranch: 'main'
    })

    expect(secondPass).toContain('# Personal Notes')
    expect(secondPass).not.toContain('repo-local-1')
    expect(secondPass).toContain('--repo id:repo-local-2')
    expect(secondPass.split(COORDINATOR_DOC_START).length).toBe(2)
  })

  it('sanitizes arbitrary workspace names into safe worktree slugs', () => {
    expect(sanitizeCrossHostSlug('  Feature / Goldeye #1  ')).toBe('feature-goldeye-1')
    expect(sanitizeCrossHostSlug('***')).toBe('workspace')
  })

  it('splits large base64 payloads on 4-character boundaries so stock Zod base64 validation passes', () => {
    const raw = Buffer.alloc(900 * 1024, 0x5a).toString('base64')
    const chunks = splitBase64IntoValidChunks(raw, 512 * 1024)
    expect(chunks.length).toBeGreaterThan(1)
    for (let index = 0; index < chunks.length - 1; index += 1) {
      expect(chunks[index]!.length % 4).toBe(0)
    }
    expect(chunks.join('')).toBe(raw)
  })

  it('clears destination before stock files.writeBase64 (wx) and validates all stock RPC schemas', async () => {
    const calls: { method: string; params: unknown }[] = []
    const callRemote: RemoteRpcCallFn = async <T>(_envId, method, params) => {
      expect(Object.hasOwn(RPC_PARAMS_BY_METHOD, method)).toBe(true)
      const schema = RPC_PARAMS_BY_METHOD[method as keyof typeof RPC_PARAMS_BY_METHOD]
      if (schema) {
        expect(() => schema.parse(params ?? {})).not.toThrow()
      }
      calls.push({ method, params })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns generic ok payload matching `{ ok: true }` for T.
      return { ok: true, result: { ok: true } as unknown as T }
    }

    const largeBase64 = Buffer.alloc(600 * 1024, 0x41).toString('base64')
    const synced = await applyFileDeltaViaStockRemoteRpc({
      targetEnvironmentId: '67a6278d-f4aa-460c-8c22-dd44f175ad89',
      remoteWorktreeSelector: 'id:wt-1',
      fileDelta: {
        deletes: ['obsolete.txt'],
        writes: [{ relativePath: 'src/existing.ts', contentBase64: largeBase64 }]
      },
      callRemote
    })

    expect(synced).toBe(2)
    expect(calls.map((c) => c.method)).toEqual([
      'files.delete',
      'files.delete',
      'files.writeBase64',
      'files.writeBase64Chunk'
    ])
    expect(calls[0]?.params).toEqual({
      worktree: 'id:wt-1',
      relativePath: 'obsolete.txt',
      expectedExecutionHostId: 'local'
    })
    expect(calls[1]?.params).toEqual({
      worktree: 'id:wt-1',
      relativePath: 'src/existing.ts',
      expectedExecutionHostId: 'local'
    })
    expect(calls[2]?.params).toMatchObject({
      worktree: 'id:wt-1',
      relativePath: 'src/existing.ts',
      expectedExecutionHostId: 'local'
    })
    expect(calls[3]?.params).toMatchObject({
      worktree: 'id:wt-1',
      relativePath: 'src/existing.ts',
      append: true,
      expectedExecutionHostId: 'local'
    })
  })

  it('includes expectedExecutionHostId=local when writing CLAUDE.local.md to stock remote runtime', async () => {
    const calls: { method: string; params: unknown }[] = []
    const callRemote: RemoteRpcCallFn = async <T>(_envId, method, params) => {
      expect(Object.hasOwn(RPC_PARAMS_BY_METHOD, method)).toBe(true)
      const schema = RPC_PARAMS_BY_METHOD[method as keyof typeof RPC_PARAMS_BY_METHOD]
      if (schema) {
        expect(() => schema.parse(params ?? {})).not.toThrow()
      }
      calls.push({ method, params })
      if (method === 'files.read') {
        return { ok: false, message: 'ENOENT' }
      }
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns generic ok payload matching FileWriteResult for T.
      return { ok: true, result: { status: 'ok' } as unknown as T }
    }

    await syncManagedClaudeLocalCoordinatorDoc({
      targetEnvironmentId: '67a6278d-f4aa-460c-8c22-dd44f175ad89',
      remoteWorktreeSelector: 'id:wt-1',
      context: {
        remoteServerName: 'us-macmini',
        localMachineName: 'MacBookPro',
        localRuntimeId: 'rt-local',
        localRepoId: 'repo-1',
        localRepoName: 'e2e-dirty-probe',
        localWorktreePath: '/local/e2e-dirty-probe',
        localBranch: 'main'
      },
      callRemote
    })

    expect(calls.map((c) => c.method)).toEqual(['files.read', 'files.write'])
    expect(calls[1]?.params).toMatchObject({
      worktree: 'id:wt-1',
      relativePath: 'CLAUDE.local.md',
      expectedExecutionHostId: 'local'
    })
  })

  it('provisions a remote scratch repository for local-only projects without a GitHub remote and validates all RPC schemas', async () => {
    const calls: { method: string; params: unknown }[] = []
    const callRemote: RemoteRpcCallFn = async <T>(_envId, method, params) => {
      expect(Object.hasOwn(RPC_PARAMS_BY_METHOD, method)).toBe(true)
      const schema = RPC_PARAMS_BY_METHOD[method as keyof typeof RPC_PARAMS_BY_METHOD]
      if (schema) {
        expect(() => schema.parse(params ?? {})).not.toThrow()
      }
      calls.push({ method, params })
      if (method === 'repo.defaultCreateParent') {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns RepoDefaultCreateParent reply shape.
        return { ok: true, result: { parentPath: '/Users/happy/orca/projects' } as unknown as T }
      }
      if (method === 'repo.create') {
        const req = params as { name: string; parentPath: string }
        if (req.name === 'test') {
          // Simulate targetNotEmpty on initial name, forcing repo.add adoption attempt then suffix fallback
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns RepoCreateFailure shape.
          return {
            ok: true,
            result: {
              error: 'Folder test is not empty',
              errorCode: 'targetNotEmpty'
            } as unknown as T
          }
        }
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns created Repo candidate.
        return {
          ok: true,
          result: {
            repo: {
              id: 'remote-scratch-1',
              path: `${req.parentPath}/${req.name}`,
              displayName: req.name
            }
          } as unknown as T
        }
      }
      if (method === 'repo.add') {
        return { ok: false, message: 'Not a valid git repository' }
      }
      throw new Error(`Unexpected RPC ${method}`)
    }

    const provisioned = await provisionScratchRemoteRepository({
      targetEnvironmentId: '67a6278d-f4aa-460c-8c22-dd44f175ad89',
      repoDisplayName: 'test',
      localRepoId: '939e3062-a7a0-4905-9b74-9bd759d30618',
      callRemote
    })

    expect(provisioned.createdFresh).toBe(true)
    expect(provisioned.repo.id).toBe('remote-scratch-1')
    expect(provisioned.repo.path).toBe('/Users/happy/orca/projects/test-939e3062')
    expect(calls.map((c) => c.method)).toEqual([
      'repo.defaultCreateParent',
      'repo.create',
      'repo.add',
      'repo.create'
    ])
  })
})
