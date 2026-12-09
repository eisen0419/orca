import { useEffect, useRef, useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import type { CrossHostGitFileWrite } from '../../../../../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  getCrossHostInlineSession,
  subscribeCrossHostInlineSessions,
  type CrossHostInlineSessionBinding
} from './cross-host-inline-session-registry'
import {
  getOrCreateCrossHostPairSyncState,
  resolveCrossHostSyncConflict,
  runCrossHostPairLiveSyncTick,
  seedCrossHostPairBaseline,
  type CrossHostPairSyncState,
  type CrossHostSyncConflict
} from './cross-host-live-folder-sync-engine'

const WORKING_SYNC_INTERVAL_MS = 2_000
const IDLE_VISIBLE_SYNC_INTERVAL_MS = 4_000

function notifyNewConflicts(
  pair: CrossHostPairSyncState,
  remoteName: string,
  conflicts: readonly CrossHostSyncConflict[]
): void {
  for (const conflict of conflicts) {
    const signature = `${conflict.localSha256 ?? 'deleted'}::${conflict.remoteSha256 ?? 'deleted'}`
    if (pair.notifiedConflictSignatures.get(conflict.relativePath) === signature) {
      continue
    }
    pair.notifiedConflictSignatures.set(conflict.relativePath, signature)
    toast.warning(`Both local folder and ${remoteName} modified ${conflict.relativePath}`, {
      description: 'Local file was kept untouched to prevent overwriting your changes.',
      duration: 12_000,
      action: {
        label: `Apply ${remoteName}`,
        onClick: () => {
          void resolveCrossHostSyncConflict(pair, conflict.relativePath, 'accept-remote')
            .then(() => {
              toast.success(`Applied ${remoteName} version of ${conflict.relativePath}`)
            })
            .catch((error: unknown) => {
              toast.error(`Couldn't apply ${conflict.relativePath}`, {
                description: error instanceof Error ? error.message : 'Conflict resolution failed'
              })
            })
        }
      },
      cancel: {
        label: 'Keep local',
        onClick: () => {
          void resolveCrossHostSyncConflict(pair, conflict.relativePath, 'keep-local')
            .then(() => {
              toast.success(`Kept local ${conflict.relativePath} and updated ${remoteName}`)
            })
            .catch((error: unknown) => {
              toast.error(`Couldn't push local ${conflict.relativePath}`, {
                description: error instanceof Error ? error.message : 'Conflict resolution failed'
              })
            })
        }
      }
    })
  }
}

export async function seedCrossHostInlineWorkspaceBaseline(args: {
  localWorktreeId: string
  remoteEnvironmentId: string
  remoteWorktreeId: string
  headSha: string | null
  initialWrites: readonly CrossHostGitFileWrite[]
}): Promise<void> {
  await seedCrossHostPairBaseline(args)
}

export async function syncCrossHostInlineWorkspaceNow(
  binding: CrossHostInlineSessionBinding
): Promise<void> {
  const pair = getOrCreateCrossHostPairSyncState({
    localWorktreeId: binding.localWorktreeId,
    remoteEnvironmentId: binding.remoteEnvironmentId,
    remoteWorktreeId: binding.remoteWorktreeId
  })
  const result = await runCrossHostPairLiveSyncTick(pair)
  if (result.conflicts.length > 0) {
    notifyNewConflicts(pair, binding.remoteEnvironmentName, result.conflicts)
  }
}

export async function syncCrossHostInlineWorkspaceBeforeSend(
  sessionId: string | null | undefined
): Promise<void> {
  const binding = getCrossHostInlineSession(sessionId)
  if (!binding) {
    return
  }
  await syncCrossHostInlineWorkspaceNow(binding).catch(() => undefined)
}

export function useCrossHostInlineWorkspaceLiveSync(
  sessionId: string,
  isWorking: boolean,
  isVisible: boolean
): void {
  const binding = useSyncExternalStore(
    subscribeCrossHostInlineSessions,
    () => getCrossHostInlineSession(sessionId),
    () => null
  )
  const wasWorkingRef = useRef(isWorking)

  useEffect(() => {
    if (!binding) {
      wasWorkingRef.current = isWorking
      return
    }
    const trigger = (): void => {
      void syncCrossHostInlineWorkspaceNow(binding).catch(() => undefined)
    }

    if (wasWorkingRef.current && !isWorking) {
      trigger()
    }
    wasWorkingRef.current = isWorking

    if (!isWorking && !isVisible) {
      return
    }

    trigger()
    const intervalMs = isWorking ? WORKING_SYNC_INTERVAL_MS : IDLE_VISIBLE_SYNC_INTERVAL_MS
    const timer = setInterval(trigger, intervalMs)
    const onWindowFocus = (): void => {
      trigger()
    }
    window.addEventListener('focus', onWindowFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onWindowFocus)
    }
  }, [binding, isVisible, isWorking])
}
