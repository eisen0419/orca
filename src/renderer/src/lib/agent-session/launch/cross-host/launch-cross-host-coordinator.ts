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
import {
  applyFileDeltaViaStockRemoteRpc,
  callRemoteRuntime,
  provisionScratchRemoteRepository,
  syncManagedClaudeLocalCoordinatorDoc
} from './cross-host-stock-file-sync'
import { provisionCrossHostDelegateBridge } from './cross-host-delegate-provision'

export {
  buildManagedClaudeLocalCoordinatorDoc,
  callRemoteRuntime,
  COORDINATOR_DOC_END,
  COORDINATOR_DOC_START,
  detectCrossHostCoordinatorTarget,
  matchRemoteRepository,
  matchRemoteWorktree,
  provisionScratchRemoteRepository,
  sanitizeCrossHostSlug,
  syncManagedClaudeLocalCoordinatorDoc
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
      'repo.list',
      {}
    )
    if (!repoListRes.ok) {
      throw new Error(repoListRes.message)
    }
    let remoteRepo = matchRemoteRepository(repoListRes.result.repos ?? [], {
      canonicalKey,
      repoDisplayName
    })
    let createdFreshRemoteRepo = false

    if (!remoteRepo && remoteUrl) {
      toast.loading(`Cloning ${repoDisplayName} on ${args.targetEnvironmentName}…`, { id: toastId })
      const parentRes = await callRemoteRuntime<{ parentPath: string }>(
        args.targetEnvironmentId,
        'repo.defaultCreateParent'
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
      toast.loading(`Creating ${repoDisplayName} on ${args.targetEnvironmentName}…`, {
        id: toastId
      })
      const provisioned = await provisionScratchRemoteRepository({
        targetEnvironmentId: args.targetEnvironmentId,
        repoDisplayName,
        localRepoId: snapshot.repoId,
        callRemote: callRemoteRuntime
      })
      remoteRepo = provisioned.repo
      createdFreshRemoteRepo = provisioned.createdFresh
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
        ...(snapshot.stagedPaths ? { stagedPaths: snapshot.stagedPaths } : {}),
        ...(createdFreshRemoteRepo ? { allowDivergedTarget: true } : {})
      })

      if (bundleApply.ok) {
        syncedCount = bundleApply.result.appliedWrites + bundleApply.result.appliedDeletes
      } else if (bundleApply.code === 'method_not_found') {
        syncedCount = await applyFileDeltaViaStockRemoteRpc({
          targetEnvironmentId: args.targetEnvironmentId,
          remoteWorktreeSelector,
          fileDelta: snapshot.fileDelta,
          callRemote: callRemoteRuntime
        })
      } else {
        throw new Error(bundleApply.message)
      }
    }

    const [localStatus, preparedBridge] = await Promise.all([
      window.api.runtime.getStatus().catch(() => null),
      provisionCrossHostDelegateBridge({
        targetEnvironmentId: args.targetEnvironmentId,
        remoteWorktreeSelector,
        localWorktreeId: args.localWorktreeId,
        callRemote: callRemoteRuntime,
        force: true
      }).catch(() => null)
    ])
    await syncManagedClaudeLocalCoordinatorDoc({
      targetEnvironmentId: args.targetEnvironmentId,
      remoteWorktreeSelector,
      context: {
        remoteServerName: args.targetEnvironmentName,
        localMachineName:
          preparedBridge?.machineName || localStatus?.machineName || 'local desktop',
        localRuntimeId: preparedBridge?.runtimeId ?? localStatus?.runtimeId ?? null,
        localRepoId: snapshot.repoId,
        localRepoName: repoDisplayName,
        localWorktreePath: snapshot.worktreePath,
        localBranch: snapshot.branch,
        ...(preparedBridge?.agents ? { clientAgents: preparedBridge.agents } : {})
      },
      callRemote: callRemoteRuntime
    })

    await useAppStore
      .getState()
      .fetchRepos({ runtimeEnvironmentId: args.targetEnvironmentId })
      .catch(() => undefined)
    await useAppStore
      .getState()
      .fetchWorktrees(remoteRepo.id, {
        executionHostId: args.remoteExecutionHostId,
        forceFresh: true
      })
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
      workspaceExecutionHostId: args.remoteExecutionHostId,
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
    if (launchResult && 'refused' in launchResult) {
      throw new Error(launchResult.recovery ?? 'Remote host refused Claude session launch')
    }

    if (launchResult?.surface.kind === 'local-chat') {
      const { tabId } = launchResult.surface
      if (args.onFocusChat) {
        args.onFocusChat(tabId)
      } else {
        requestNativeChatComposerFocus(tabId)
      }
    }

    const skippedCount = snapshot.skippedOversized?.length ?? 0
    const parts = [
      ...(syncedCount > 0 ? [`${syncedCount} ${syncedCount === 1 ? 'file' : 'files'} synced`] : []),
      ...(skippedCount > 0
        ? [`${skippedCount} large/build ${skippedCount === 1 ? 'item' : 'items'} skipped`]
        : [])
    ]
    if (parts.length > 0) {
      toast.success(`Opened Claude on ${args.targetEnvironmentName} (${parts.join(', ')})`, {
        id: toastId
      })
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
