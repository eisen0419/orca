import type { NewTabAgentMenuRow } from '../../../../../../shared/agent-launch/picker/agent-launch-picker-rows'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import type { CrossHostDelegateCatalogAgent } from '../../../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import type { CrossHostGitBundleSnapshotResult } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import { getExecutionHostIdForWorktree } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { useAppStore } from '@/store/index'

export const COORDINATOR_DOC_START = '<!-- orca-cross-host-coordinator:start -->'
export const COORDINATOR_DOC_END = '<!-- orca-cross-host-coordinator:end -->'

export type RemoteRepoCandidate = {
  id: string
  path: string
  displayName: string
  hiddenAt?: number | null
  gitRemoteIdentity?: {
    canonicalKey?: string | null
    remoteUrl?: string | null
  } | null
}

export type RemoteWorktreeCandidate = {
  id: string
  repoId: string
  path: string
  displayName: string
  branch?: string | null
  isMainWorktree?: boolean
}

export function sanitizeCrossHostSlug(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'workspace'
}

function pathLeafLower(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
}

function normalizeCanonicalRepoKey(value: string | null | undefined): string | null {
  const cleaned = value
    ?.trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .toLowerCase()
  return cleaned || null
}

export function matchRemoteRepository(
  remoteRepos: readonly RemoteRepoCandidate[],
  criteria: { canonicalKey: string | null; repoDisplayName: string }
): RemoteRepoCandidate | null {
  const canonical = normalizeCanonicalRepoKey(criteria.canonicalKey)
  if (canonical) {
    const visibleMatch = remoteRepos.find(
      (repo) =>
        !repo.hiddenAt &&
        normalizeCanonicalRepoKey(repo.gitRemoteIdentity?.canonicalKey) === canonical
    )
    if (visibleMatch) {
      return visibleMatch
    }
    const anyMatch = remoteRepos.find(
      (repo) => normalizeCanonicalRepoKey(repo.gitRemoteIdentity?.canonicalKey) === canonical
    )
    if (anyMatch) {
      return anyMatch
    }
  }
  const wantedName = criteria.repoDisplayName.trim().toLowerCase()
  if (!wantedName) {
    return null
  }
  return (
    remoteRepos.find(
      (repo) => !repo.hiddenAt && repo.displayName.trim().toLowerCase() === wantedName
    ) ??
    remoteRepos.find((repo) => repo.displayName.trim().toLowerCase() === wantedName) ??
    null
  )
}

export function matchRemoteWorktree(
  remoteWorktrees: readonly RemoteWorktreeCandidate[],
  remoteRepoPath: string,
  snapshot: Pick<
    CrossHostGitBundleSnapshotResult,
    'isMainWorktree' | 'worktreeDisplayName' | 'worktreePath' | 'branch'
  >
): RemoteWorktreeCandidate | null {
  if (remoteWorktrees.length === 0) {
    return null
  }
  if (snapshot.isMainWorktree) {
    return (
      remoteWorktrees.find((wt) => wt.isMainWorktree || wt.path === remoteRepoPath) ??
      remoteWorktrees[0] ??
      null
    )
  }
  const localLeaf = pathLeafLower(snapshot.worktreePath)
  const wantedDisplay = snapshot.worktreeDisplayName.trim().toLowerCase()
  const wantedBranch = snapshot.branch?.trim().toLowerCase() || null
  return (
    remoteWorktrees.find((wt) => {
      const remoteLeaf = pathLeafLower(wt.path)
      if (wantedDisplay && wt.displayName.trim().toLowerCase() === wantedDisplay) {
        return true
      }
      if (localLeaf && remoteLeaf === localLeaf) {
        return true
      }
      if (wantedBranch && wt.branch?.trim().toLowerCase() === wantedBranch && !wt.isMainWorktree) {
        return true
      }
      return false
    }) ?? null
  )
}

export function buildManagedClaudeLocalCoordinatorDoc(
  existingContent: string | null | undefined,
  info: {
    remoteServerName: string
    localMachineName: string
    localRuntimeId: string | null
    localRepoId: string
    localRepoName: string
    localWorktreePath: string
    localBranch: string | null
    clientAgents?: readonly CrossHostDelegateCatalogAgent[]
  }
): string {
  const agentCatalogLines =
    info.clientAgents && info.clientAgents.length > 0
      ? [
          `- **Installed models on \`${info.localMachineName}\`**: ${info.clientAgents
            .map((entry) => {
              const topModels = entry.models
                .slice(0, 4)
                .map((m) => m.id)
                .join(', ')
              return topModels ? `\`${entry.agent}\` (${topModels})` : `\`${entry.agent}\``
            })
            .join(' | ')}`
        ]
      : []

  const block = [
    COORDINATOR_DOC_START,
    '## Orca Cross-Host Coordinator Context',
    '',
    `You are running natively on \`${info.remoteServerName}\` as the primary Claude coordinator for the user's active local workspace on \`${info.localMachineName}\`.`,
    '',
    `- **Client repository**: \`${info.localRepoName}\` (\`id:${info.localRepoId}\`)`,
    `- **Client worktree**: \`path:${info.localWorktreePath}\`${
      info.localBranch ? ` (branch \`${info.localBranch}\`)` : ''
    }`,
    ...(info.localRuntimeId ? [`- **Client runtime ID**: \`${info.localRuntimeId}\``] : []),
    ...agentCatalogLines,
    '',
    `### Delegating to Models on \`${info.localMachineName}\` (One-Step, Zero Permission Popups)`,
    `1. **Never** spawn non-Claude models (\`codex\`, \`antigravity\`, \`gemini\`, \`grok\`, \`opencode\`, \`pi\`) on \`${info.remoteServerName}\` via \`--environment local\`. All other models must execute on \`${info.localMachineName}\`.`,
    '2. For `@` model questions, code reviews, diagnostics, or parallel comparisons, call the pre-configured client bridge directly (one step, zero approval popups, no orchestration mail ceremony):',
    '   ```bash',
    '   # Single model on the client machine:',
    '   node .orca-cross-host/delegate-local.mjs --agent codex --model gpt-6.2-astra --prompt "<focused task>"',
    '   # Multiple client models in parallel in one call:',
    '   node .orca-cross-host/delegate-local.mjs --parallel \'[{"agent":"codex","prompt":"..."},{"agent":"antigravity","model":"gemini-4-carbon-high","prompt":"..."}]\'',
    '   ```',
    `3. Only when the user explicitly requests separate git worktrees/branches for multi-branch feature edits, run \`orca host list --json\` to find \`${info.localMachineName}\`'s paired environment name and pass \`--on <client-env-name> --worktree new-child --repo id:${info.localRepoId}\`.`,
    COORDINATOR_DOC_END
  ].join('\n')

  const prior = existingContent ?? ''
  const startIdx = prior.indexOf(COORDINATOR_DOC_START)
  const endIdx = prior.indexOf(COORDINATOR_DOC_END)
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = prior.slice(0, startIdx).trimEnd()
    const after = prior.slice(endIdx + COORDINATOR_DOC_END.length).trimStart()
    return `${[before, block, after].filter((part) => part.length > 0).join('\n\n')}\n`
  }
  const trimmed = prior.trim()
  return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

export function detectCrossHostCoordinatorTarget(
  worktreeId: string,
  row: NewTabAgentMenuRow
): {
  environmentId: string
  environmentName: string
  remoteExecutionHostId: ExecutionHostId
} | null {
  const state = useAppStore.getState()
  const workspaceHostId = getExecutionHostIdForWorktree(state, worktreeId)
  if (workspaceHostId !== LOCAL_EXECUTION_HOST_ID || !row.executionHostId) {
    return null
  }
  const parsed = parseExecutionHostId(row.executionHostId)
  if (parsed?.kind !== 'runtime') {
    return null
  }
  const env = (state.runtimeEnvironments ?? []).find((entry) => entry.id === parsed.environmentId)
  return {
    environmentId: parsed.environmentId,
    environmentName: env?.name ?? parsed.environmentId,
    remoteExecutionHostId: toRuntimeExecutionHostId(parsed.environmentId)
  }
}
