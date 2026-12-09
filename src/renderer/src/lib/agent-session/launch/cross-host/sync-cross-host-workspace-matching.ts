import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import type { AppState } from '@/store/types'
import {
  matchRemoteRepository,
  matchRemoteWorktree,
  type RemoteRepoCandidate,
  type RemoteWorktreeCandidate
} from './cross-host-coordinator-matching'

const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template'])

export function isExcludedClientCrossHostPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  const name = (parts.at(-1) ?? '').toLowerCase()
  if (
    !name ||
    name === 'claude.local.md' ||
    parts.includes('.git') ||
    parts.some((seg) => seg.toLowerCase() === '.orca-cross-host')
  ) {
    return true
  }
  if ((name === '.env' || name.startsWith('.env.')) && !SAFE_ENV_TEMPLATES.has(name)) {
    return true
  }
  return name === '.npmrc' || name.endsWith('.pem') || name.endsWith('.key')
}

export function resolvePairedLocalWorktreeForRemote(
  state: Pick<AppState, 'repos' | 'worktreesByRepo'>,
  remoteEnvironmentId: string,
  remoteWorktreeId: string
): {
  localWorktreeId: string
  localWorktreeDisplayName: string
  localRepoDisplayName: string
} | null {
  const remoteHostId = `runtime:${remoteEnvironmentId}`
  let remoteRepo: (typeof state.repos)[number] | undefined
  let remoteWorktree: (typeof state.worktreesByRepo)[string][number] | undefined
  for (const repo of state.repos) {
    if ((repo.executionHostId ?? LOCAL_EXECUTION_HOST_ID) !== remoteHostId) {
      continue
    }
    const found = (state.worktreesByRepo[repo.id] ?? []).find((wt) => wt.id === remoteWorktreeId)
    if (found) {
      remoteRepo = repo
      remoteWorktree = found
      break
    }
  }
  if (!remoteRepo || !remoteWorktree) {
    return null
  }
  const localRepos = state.repos.filter(
    (repo) => (repo.executionHostId ?? LOCAL_EXECUTION_HOST_ID) === LOCAL_EXECUTION_HOST_ID
  )
  const localCandidates: RemoteRepoCandidate[] = localRepos.map((repo) => ({
    id: repo.id,
    path: repo.path,
    displayName: repo.displayName,
    gitRemoteIdentity: repo.gitRemoteIdentity
  }))
  const matchedLocalRepo = matchRemoteRepository(localCandidates, {
    canonicalKey: remoteRepo.gitRemoteIdentity?.canonicalKey ?? null,
    repoDisplayName: remoteRepo.displayName
  })
  if (!matchedLocalRepo) {
    return null
  }
  const localWts = state.worktreesByRepo[matchedLocalRepo.id] ?? []
  const wtCandidates: RemoteWorktreeCandidate[] = localWts.map((wt) => ({
    id: wt.id,
    repoId: wt.repoId,
    path: wt.path,
    branch: wt.branch,
    displayName: wt.displayName,
    isMainWorktree: wt.isMainWorktree
  }))
  const matchedLocalWt = matchRemoteWorktree(wtCandidates, matchedLocalRepo.path, {
    branch: remoteWorktree.branch ?? null,
    worktreeDisplayName: remoteWorktree.displayName,
    worktreePath: remoteWorktree.path,
    isMainWorktree: remoteWorktree.isMainWorktree === true
  })
  if (!matchedLocalWt) {
    return null
  }
  return {
    localWorktreeId: matchedLocalWt.id,
    localWorktreeDisplayName: matchedLocalWt.displayName || matchedLocalRepo.displayName || 'local',
    localRepoDisplayName: matchedLocalRepo.displayName || 'repository'
  }
}
