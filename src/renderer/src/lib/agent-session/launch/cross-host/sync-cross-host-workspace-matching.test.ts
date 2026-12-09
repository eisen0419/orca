import { describe, expect, it } from 'vitest'
import type { Repo } from '@/../../shared/repository/repo-types'
import { resolvePairedLocalWorktreeForRemote } from './sync-cross-host-workspace-matching'

function makeRepo(
  overrides: Partial<Repo> & { id: string; path: string; displayName: string }
): Repo {
  return {
    badgeColor: '#64748b',
    addedAt: 1,
    ...overrides
  } as Repo
}

describe('resolvePairedLocalWorktreeForRemote', () => {
  it('matches local worktree by canonical git remote identity even when folder names differ', () => {
    const localRepo = makeRepo({
      id: 'local-repo-1',
      path: '/Users/dev/code/orca-client',
      displayName: 'orca-client',
      executionHostId: 'local',
      gitRemoteIdentity: {
        canonicalKey: 'github.com/eisen0419/orca',
        remoteName: 'origin',
        remoteUrl: 'git@github.com:eisen0419/orca.git'
      }
    })
    const remoteRepo = makeRepo({
      id: 'remote-repo-1',
      path: '/Users/remote/workspaces/orca-fork',
      displayName: 'orca-fork',
      executionHostId: 'runtime:env-1',
      gitRemoteIdentity: {
        canonicalKey: 'GitHub.com/Eisen0419/Orca.git',
        remoteName: 'origin',
        remoteUrl: 'https://github.com/eisen0419/orca.git'
      }
    })
    const matched = resolvePairedLocalWorktreeForRemote(
      {
        repos: [localRepo, remoteRepo],
        worktreesByRepo: {
          'local-repo-1': [
            {
              id: 'local-repo-1::/Users/dev/code/orca-client',
              repoId: 'local-repo-1',
              path: '/Users/dev/code/orca-client',
              displayName: 'orca-client',
              branch: 'refs/heads/feat/sync',
              isMainWorktree: true
            } as never
          ],
          'remote-repo-1': [
            {
              id: 'remote-repo-1::/Users/remote/workspaces/orca-fork',
              repoId: 'remote-repo-1',
              path: '/Users/remote/workspaces/orca-fork',
              displayName: 'orca-fork',
              branch: 'refs/heads/feat/sync',
              isMainWorktree: true
            } as never
          ]
        }
      },
      'env-1',
      'remote-repo-1::/Users/remote/workspaces/orca-fork'
    )
    expect(matched).toEqual({
      localWorktreeId: 'local-repo-1::/Users/dev/code/orca-client',
      localWorktreeDisplayName: 'orca-client',
      localRepoDisplayName: 'orca-client'
    })
  })
})
