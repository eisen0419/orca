import { describe, expect, it } from 'vitest'
import {
  buildManagedClaudeLocalCoordinatorDoc,
  COORDINATOR_DOC_END,
  COORDINATOR_DOC_START,
  matchRemoteRepository,
  matchRemoteWorktree,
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
})
