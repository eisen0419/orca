import { basename } from 'node:path'
import { getAppEnvironment } from '../../../../../shared/app-lifecycle/app-environment'
import {
  CrossHostDelegateCatalogParams,
  CrossHostDelegatePrepareParams,
  CrossHostDelegateTaskSchema,
  CrossHostPairingSyncClientEndpointParams,
  type CrossHostDelegateCatalogResult,
  type CrossHostDelegatePrepareResult,
  type CrossHostDelegateTaskResult,
  type CrossHostPairingSyncClientEndpointResult
} from '../../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import {
  CrossHostGitBundleApplyParams,
  CrossHostGitBundleSnapshotParams,
  CrossHostGitDeltaParams,
  type CrossHostGitBundleSnapshotResult,
  type CrossHostGitDeltaResult
} from '../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  discoverCrossHostClientAgents,
  resolveLocalMachineDisplayName
} from '../../../../cross-host-coordinator/cross-host-delegate-catalog'
import { runLocalDelegatedAgentTask } from '../../../../cross-host-coordinator/cross-host-delegate-runner'
import {
  prepareCrossHostClientDelegation,
  readLiveOrcaWebSocketPort,
  syncPairedClientEndpointInStore
} from '../../../../cross-host-coordinator/cross-host-delegate-server'
import {
  applyCrossHostGitSnapshot,
  createCrossHostGitSnapshot
} from '../../../../cross-host-coordinator/cross-host-git-bundle'
import { scanCrossHostLocalDelta } from '../../../../cross-host-coordinator/cross-host-git-delta'
import { defineMethod, notShared } from '../../core'

export const CROSS_HOST_GIT_BUNDLE_METHODS = [
  defineMethod({
    name: 'crossHostGitBundle.snapshot',
    ...notShared('workspace'),
    params: CrossHostGitBundleSnapshotParams,
    handler: async (params, { runtime }): Promise<CrossHostGitBundleSnapshotResult> => {
      const worktree = await runtime.showManagedWorktree(params.worktree, undefined, {
        matchFolders: true
      })
      const snapshot = await createCrossHostGitSnapshot(
        worktree.path,
        params.maxBytes ? { maxBytes: params.maxBytes } : undefined
      )
      const repoFromKey = snapshot.canonicalKey?.split('/').pop()
      const repoDisplayName = repoFromKey || basename(worktree.path) || 'workspace'
      return {
        worktreeId: worktree.id,
        worktreePath: worktree.path,
        worktreeDisplayName: worktree.displayName || basename(worktree.path),
        isMainWorktree: worktree.isMainWorktree === true,
        repoId: worktree.repoId,
        repoDisplayName,
        ...snapshot
      }
    }
  }),
  defineMethod({
    name: 'crossHostGitBundle.apply',
    ...notShared('workspace'),
    params: CrossHostGitBundleApplyParams,
    handler: async (params, { runtime }) => {
      const worktree = await runtime.showManagedWorktree(params.worktree, undefined, {
        matchFolders: true
      })
      return applyCrossHostGitSnapshot(worktree.path, {
        bundleBase64: params.bundleBase64,
        branch: params.branch,
        headSha: params.headSha,
        fileDelta: params.fileDelta,
        stagedPaths: params.stagedPaths,
        allowDivergedTarget: params.allowDivergedTarget
      })
    }
  }),
  defineMethod({
    name: 'crossHostGitBundle.delta',
    ...notShared('workspace'),
    params: CrossHostGitDeltaParams,
    handler: async (params, { runtime }): Promise<CrossHostGitDeltaResult> => {
      const worktree = await runtime.showManagedWorktree(params.worktree, undefined, {
        matchFolders: true
      })
      return scanCrossHostLocalDelta(worktree.path, {
        knownHashes: params.knownHashes,
        baselinePaths: params.baselinePaths,
        ...(params.maxBytes ? { maxBytes: params.maxBytes } : {})
      })
    }
  }),
  defineMethod({
    name: 'crossHostDelegate.catalog',
    ...notShared('workspace'),
    params: CrossHostDelegateCatalogParams,
    handler: async (params, { runtime }): Promise<CrossHostDelegateCatalogResult> => {
      const userDataPath = getAppEnvironment().getPath('userData')
      const status = runtime.getStatus()
      const [agents, orcaWsPort] = await Promise.all([
        discoverCrossHostClientAgents({ forceRefresh: params?.forceRefresh === true }),
        readLiveOrcaWebSocketPort(userDataPath)
      ])
      return {
        machineName: resolveLocalMachineDisplayName(status.machineName),
        runtimeId: status.runtimeId ?? null,
        orcaWsPort,
        agents
      }
    }
  }),
  defineMethod({
    name: 'crossHostDelegate.prepare',
    ...notShared('workspace'),
    params: CrossHostDelegatePrepareParams,
    handler: async (params, { runtime }): Promise<CrossHostDelegatePrepareResult> => {
      const userDataPath = getAppEnvironment().getPath('userData')
      const status = runtime.getStatus()
      let localWorktreePath: string | null = null
      if (params.worktree) {
        const worktree = await runtime
          .showManagedWorktree(params.worktree, undefined, { matchFolders: true })
          .catch(() => null)
        localWorktreePath = worktree?.path ?? null
      }
      return await prepareCrossHostClientDelegation({
        userDataPath,
        machineName: status.machineName,
        runtimeId: status.runtimeId,
        localWorktreePath
      })
    }
  }),
  defineMethod({
    name: 'crossHostDelegate.ask',
    ...notShared('workspace'),
    params: CrossHostDelegateTaskSchema,
    handler: async (params, { runtime }): Promise<CrossHostDelegateTaskResult> => {
      const status = runtime.getStatus()
      return await runLocalDelegatedAgentTask(params, {
        machineName: status.machineName
      })
    }
  }),
  defineMethod({
    name: 'crossHostPairing.syncClientEndpoint',
    ...notShared('workspace'),
    params: CrossHostPairingSyncClientEndpointParams,
    handler: async (params): Promise<CrossHostPairingSyncClientEndpointResult> => {
      const userDataPath = getAppEnvironment().getPath('userData')
      return await syncPairedClientEndpointInStore(userDataPath, params)
    }
  })
]
