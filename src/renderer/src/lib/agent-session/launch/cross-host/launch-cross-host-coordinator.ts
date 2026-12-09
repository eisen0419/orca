import { toast } from 'sonner'
import {
  agentPickerFreshLaunchInputs,
  type AgentPickerDraft,
  type AgentPickerEntry
} from '../../../../../../shared/agent-launch/picker/agent-launch-picker'
import type { NewTabAgentMenuRow } from '../../../../../../shared/agent-launch/picker/agent-launch-picker-rows'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { createNonSecureContextUuid } from '../../../../../../shared/identifiers/non-secure-context-uuid'
import type { CrossHostGitBundleSnapshotResult } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import type { LaunchSource } from '../../../../../../shared/telemetry/schemas/telemetry-property-schemas'
import { requestNativeChatComposerFocus } from '@/components/native-chat/composer/focus/native-chat-composer-focus-intent'
import { activateAndRevealWorktreeWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store/index'
import { repoMatchesHostIdentity } from '@/store/repos/repo-host-identity'
import { launchAgentInNewTabWithOutcome } from '../new-tab/launch-agent-in-new-tab'
import {
  buildManagedClaudeLocalCoordinatorDoc,
  COORDINATOR_DOC_END,
  COORDINATOR_DOC_START,
  detectCrossHostCoordinatorTarget,
  matchRemoteRepository,
  matchRemoteWorktree,
  sanitizeCrossHostSlug,
  type RemoteRepoCandidate,
  type RemoteWorktreeCandidate
} from './cross-host-coordinator-matching'

export {
  buildManagedClaudeLocalCoordinatorDoc,
  COORDINATOR_DOC_END,
  COORDINATOR_DOC_START,
  detectCrossHostCoordinatorTarget,
  matchRemoteRepository,
  matchRemoteWorktree,
  sanitizeCrossHostSlug
}

export async function callRemoteRuntime<T>(
  environmentId: string,
  method: string,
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

export async function launchCrossHostCoordinatorFromLocalWorkspace(args: {
  localWorktreeId: string
  targetEnvironmentId: string
  targetEnvironmentName: string
  remoteExecutionHostId: ExecutionHostId
  row: NewTabAgentMenuRow
  draft?: AgentPickerDraft
  pickerEntry?: AgentPickerEntry
  prompt?: string
  promptDelivery?: 'auto-submit' | 'draft' | 'submit-after-ready'
  launchSource?: LaunchSource
  onFocusChat?: (tabId: string) => void
}): Promise<void> {
  const toastId = toast.loading(`Syncing workspace to ${args.targetEnvironmentName}…`)
  try {
    const localSnapshotCall = await window.api.runtime.call({
      method: 'crossHostGitBundle.snapshot',
      params: { worktree: `id:${args.localWorktreeId}` }
    })
    if (!localSnapshotCall.ok) {
      throw new Error(localSnapshotCall.error?.message ?? 'Could not snapshot local workspace')
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostGitBundle.snapshot handler returns CrossHostGitBundleSnapshotResult validated by CrossHostGitBundleSnapshotParams.
    const snapshot = localSnapshotCall.result as CrossHostGitBundleSnapshotResult
    const initialState = useAppStore.getState()
    const localRepo = initialState.repos.find((repo) =>
      repoMatchesHostIdentity(repo, snapshot.repoId, LOCAL_EXECUTION_HOST_ID)
    )
    const canonicalKey = snapshot.canonicalKey ?? localRepo?.gitRemoteIdentity?.canonicalKey ?? null
    const remoteUrl = snapshot.remoteUrl ?? localRepo?.gitRemoteIdentity?.remoteUrl ?? null
    const repoDisplayName = localRepo?.displayName || snapshot.repoDisplayName

    const repoListRes = await callRemoteRuntime<{ repos?: RemoteRepoCandidate[] }>(
      args.targetEnvironmentId,
      'repo.list'
    )
    if (!repoListRes.ok) {
      throw new Error(repoListRes.message)
    }
    let remoteRepo = matchRemoteRepository(repoListRes.result.repos ?? [], {
      canonicalKey,
      repoDisplayName
    })

    if (!remoteRepo && remoteUrl) {
      toast.loading(`Cloning ${repoDisplayName} on ${args.targetEnvironmentName}…`, { id: toastId })
      const parentRes = await callRemoteRuntime<{ parentPath: string }>(
        args.targetEnvironmentId,
        'repo.defaultCreateProjectParent'
      )
      if (!parentRes.ok || !parentRes.result.parentPath) {
        throw new Error(parentRes.ok ? 'Remote project parent unavailable' : parentRes.message)
      }
      const cloneRes = await callRemoteRuntime<{ repo: RemoteRepoCandidate }>(
        args.targetEnvironmentId,
        'repo.clone',
        {
          url: remoteUrl,
          destination: parentRes.result.parentPath,
          folderName: sanitizeCrossHostSlug(repoDisplayName)
        },
        120_000
      )
      if (!cloneRes.ok) {
        throw new Error(cloneRes.message)
      }
      remoteRepo = cloneRes.result.repo
    }

    if (!remoteRepo) {
      throw new Error(
        `Project "${repoDisplayName}" has no remote URL and is not registered on ${args.targetEnvironmentName} yet.`
      )
    }

    const worktreeListRes = await callRemoteRuntime<{ worktrees?: RemoteWorktreeCandidate[] }>(
      args.targetEnvironmentId,
      'worktree.list',
      { repo: `id:${remoteRepo.id}` }
    )
    if (!worktreeListRes.ok) {
      throw new Error(worktreeListRes.message)
    }
    let remoteWorktree = matchRemoteWorktree(
      worktreeListRes.result.worktrees ?? [],
      remoteRepo.path,
      snapshot
    )

    if (!remoteWorktree) {
      const createRes = await callRemoteRuntime<{ worktree: RemoteWorktreeCandidate }>(
        args.targetEnvironmentId,
        'worktree.create',
        {
          repo: `id:${remoteRepo.id}`,
          name: sanitizeCrossHostSlug(snapshot.worktreeDisplayName),
          displayName: snapshot.worktreeDisplayName,
          displayNameKind: 'user',
          runHooks: false,
          activate: false
        },
        60_000
      )
      if (!createRes.ok) {
        throw new Error(createRes.message)
      }
      remoteWorktree = createRes.result.worktree
    }

    const remoteWorktreeSelector = `id:${remoteWorktree.id}`
    let syncedCount = 0
    const hasChanges =
      Boolean(snapshot.bundleBase64) ||
      snapshot.fileDelta.writes.length > 0 ||
      snapshot.fileDelta.deletes.length > 0

    if (hasChanges) {
      const bundleApply = await callRemoteRuntime<{
        appliedBundle: boolean
        appliedWrites: number
        appliedDeletes: number
      }>(args.targetEnvironmentId, 'crossHostGitBundle.apply', {
        worktree: remoteWorktreeSelector,
        bundleBase64: snapshot.bundleBase64,
        branch: snapshot.branch,
        headSha: snapshot.headSha,
        fileDelta: snapshot.fileDelta,
        ...(snapshot.stagedPaths ? { stagedPaths: snapshot.stagedPaths } : {})
      })

      if (bundleApply.ok) {
        syncedCount = bundleApply.result.appliedWrites + bundleApply.result.appliedDeletes
      } else if (bundleApply.code === 'method_not_found') {
        for (const deletedPath of snapshot.fileDelta.deletes) {
          await callRemoteRuntime(args.targetEnvironmentId, 'files.delete', {
            worktree: remoteWorktreeSelector,
            relativePath: deletedPath
          })
          syncedCount += 1
        }
        for (const writeEntry of snapshot.fileDelta.writes) {
          const writeRes = await callRemoteRuntime(args.targetEnvironmentId, 'files.writeBase64', {
            worktree: remoteWorktreeSelector,
            relativePath: writeEntry.relativePath,
            contentBase64: writeEntry.contentBase64
          })
          if (!writeRes.ok) {
            throw new Error(writeRes.message)
          }
          syncedCount += 1
        }
      } else {
        throw new Error(bundleApply.message)
      }
    }

    const localStatus = await window.api.runtime.getStatus().catch(() => null)
    const existingClaudeLocal = await callRemoteRuntime<{ content?: string }>(
      args.targetEnvironmentId,
      'files.read',
      { worktree: remoteWorktreeSelector, relativePath: 'CLAUDE.local.md' }
    )
    const updatedDoc = buildManagedClaudeLocalCoordinatorDoc(
      existingClaudeLocal.ok ? existingClaudeLocal.result?.content : null,
      {
        remoteServerName: args.targetEnvironmentName,
        localMachineName: localStatus?.machineName || 'local desktop',
        localRuntimeId: localStatus?.runtimeId ?? null,
        localRepoId: snapshot.repoId,
        localRepoName: repoDisplayName,
        localWorktreePath: snapshot.worktreePath,
        localBranch: snapshot.branch
      }
    )
    await callRemoteRuntime(args.targetEnvironmentId, 'files.write', {
      worktree: remoteWorktreeSelector,
      relativePath: 'CLAUDE.local.md',
      content: updatedDoc
    })

    await useAppStore
      .getState()
      .fetchRepos({ runtimeEnvironmentId: args.targetEnvironmentId })
      .catch(() => undefined)
    await useAppStore
      .getState()
      .fetchWorktrees(remoteRepo.id, { executionHostId: args.remoteExecutionHostId })
      .catch(() => undefined)

    activateAndRevealWorktreeWithOutcome(remoteWorktree.id, {
      providesInitialSurface: true,
      executionHostId: args.remoteExecutionHostId,
      runtimeEnvironmentId: args.targetEnvironmentId
    })

    const effectivePrompt = args.prompt ?? (args.draft?.prompt ? args.draft.prompt : undefined)
    const launchResult = launchAgentInNewTabWithOutcome({
      requestId: createNonSecureContextUuid(),
      agent: args.row.agent,
      requestedSurface: 'chat',
      selectedExecutionHostId: args.remoteExecutionHostId,
      ...(args.draft
        ? agentPickerFreshLaunchInputs(
            args.draft,
            { surface: 'chat', executionHostId: args.remoteExecutionHostId },
            args.pickerEntry
          )
        : {}),
      worktreeId: remoteWorktree.id,
      ...(effectivePrompt !== undefined ? { prompt: effectivePrompt } : {}),
      ...(args.promptDelivery !== undefined ? { promptDelivery: args.promptDelivery } : {}),
      ...(args.launchSource !== undefined ? { launchSource: args.launchSource } : {})
    })

    if (
      launchResult &&
      !('refused' in launchResult) &&
      launchResult.surface.kind === 'local-chat'
    ) {
      const tabId = launchResult.surface.tabId
      if (args.onFocusChat) {
        args.onFocusChat(tabId)
      } else {
        requestNativeChatComposerFocus(tabId)
      }
    }

    if (syncedCount > 0) {
      toast.success(
        `Opened Claude on ${args.targetEnvironmentName} (${syncedCount} changed ${syncedCount === 1 ? 'file' : 'files'} synced)`,
        { id: toastId }
      )
    } else {
      toast.dismiss(toastId)
    }
  } catch (error) {
    toast.error(`Couldn't launch Claude on ${args.targetEnvironmentName}`, {
      id: toastId,
      description: error instanceof Error ? error.message : 'Cross-host launch failed'
    })
  }
}
