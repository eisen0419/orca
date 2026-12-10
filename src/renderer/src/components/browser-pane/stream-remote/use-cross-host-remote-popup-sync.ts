import { useCallback, useEffect, useRef } from 'react'
import { isFloatingWorkspaceId } from '../../../../../shared/workspace/identity/floating-workspace-worktree'
import { resolveRemoteBrowserWorktreeId } from '@/lib/browser/workspace/cross-host-remote-browser-hosts'
import { runtimeEnvironmentIdOrLocalUnlessTwin } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { useAppStore } from '@/store/index'
import {
  adoptNewCrossHostRemotePopupTabs,
  defaultSwitchRemoteTab,
  ensureCrossHostRemotePopupBaseline,
  noteKnownCrossHostRemotePageId,
  resetCrossHostRemotePopupSyncForTests,
  type RemoteTabListFetcher,
  type RemoteTabSwitcher
} from './cross-host-remote-popup-tracker'

export {
  adoptNewCrossHostRemotePopupTabs,
  ensureCrossHostRemotePopupBaseline,
  noteKnownCrossHostRemotePageId,
  resetCrossHostRemotePopupSyncForTests,
  type RemoteTabListFetcher,
  type RemoteTabSwitcher
}

export function resolveRemoteBrowserPaneHistory(
  historyStateKnown: boolean,
  browserTab: { canGoBack: boolean; canGoForward: boolean },
  remoteWorktreeId: string | null | undefined,
  localWorktreeId: string
): { canGoBack: boolean; canGoForward: boolean } {
  if (!historyStateKnown || (remoteWorktreeId && remoteWorktreeId !== localWorktreeId)) {
    return { canGoBack: true, canGoForward: true }
  }
  return browserTab
}

export function useCrossHostRemotePopupSync(args: {
  browserTabId: string
  localWorktreeId: string
  sourceWorkspaceId: string
  runtimeEnvironmentId: string
  remoteWorktreeId: string | null | undefined
  runtimeWorktree: string
  remotePageId: string | null
  stagedPage: boolean
  isActive: boolean
  historyStateKnown: boolean
  browserTab: { canGoBack: boolean; canGoForward: boolean }
}): {
  history: { canGoBack: boolean; canGoForward: boolean }
  onAfterPointerRelease: (button: 'left' | 'middle' | 'right') => void
} {
  const {
    browserTabId,
    localWorktreeId,
    sourceWorkspaceId,
    runtimeEnvironmentId,
    remoteWorktreeId,
    runtimeWorktree,
    remotePageId,
    stagedPage,
    isActive,
    historyStateKnown,
    browserTab
  } = args
  const timersRef = useRef<number[]>([])

  const clearScheduledTimers = useCallback((): void => {
    for (const timerId of timersRef.current) {
      window.clearTimeout(timerId)
    }
    timersRef.current = []
  }, [])

  // Hydrate missing remoteWorktreeId across app restarts for inline cross-host tabs in local worktrees.
  useEffect(() => {
    if (
      stagedPage ||
      remoteWorktreeId ||
      !remotePageId ||
      !localWorktreeId ||
      !runtimeEnvironmentId
    ) {
      return
    }
    const state = useAppStore.getState()
    if (
      isFloatingWorkspaceId(localWorktreeId) ||
      runtimeEnvironmentIdOrLocalUnlessTwin(state, localWorktreeId) !== null
    ) {
      return
    }
    let cancelled = false
    void resolveRemoteBrowserWorktreeId(localWorktreeId, runtimeEnvironmentId)
      .then((resolvedId) => {
        if (cancelled || !resolvedId) {
          return
        }
        const cur = useAppStore.getState().remoteBrowserPageHandlesByPageId[browserTabId]
        if (cur && cur.environmentId === runtimeEnvironmentId && !cur.remoteWorktreeId) {
          useAppStore.getState().setRemoteBrowserPageHandle(browserTabId, {
            ...cur,
            remoteWorktreeId: resolvedId
          })
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [
    browserTabId,
    localWorktreeId,
    remotePageId,
    remoteWorktreeId,
    runtimeEnvironmentId,
    stagedPage
  ])

  const runPopupCheck = useCallback((): void => {
    if (stagedPage || !remoteWorktreeId || !remotePageId) {
      return
    }
    void adoptNewCrossHostRemotePopupTabs({
      localWorktreeId,
      sourceWorkspaceId,
      runtimeEnvironmentId,
      remoteWorktreeId,
      runtimeWorktree,
      sourceRemotePageId: remotePageId
    })
  }, [
    localWorktreeId,
    remotePageId,
    remoteWorktreeId,
    runtimeEnvironmentId,
    runtimeWorktree,
    sourceWorkspaceId,
    stagedPage
  ])

  const onAfterPointerRelease = useCallback(
    (button: 'left' | 'middle' | 'right'): void => {
      if (
        (button !== 'left' && button !== 'middle') ||
        stagedPage ||
        !remoteWorktreeId ||
        !remotePageId
      ) {
        return
      }
      clearScheduledTimers()
      for (const delayMs of [140, 650, 1_400]) {
        const timerId = window.setTimeout(runPopupCheck, delayMs)
        timersRef.current.push(timerId)
      }
    },
    [clearScheduledTimers, remotePageId, remoteWorktreeId, runPopupCheck, stagedPage]
  )

  useEffect(() => {
    if (stagedPage || !remoteWorktreeId || !remotePageId) {
      return
    }
    noteKnownCrossHostRemotePageId(runtimeEnvironmentId, remoteWorktreeId, remotePageId)
    void ensureCrossHostRemotePopupBaseline(runtimeEnvironmentId, remoteWorktreeId)
  }, [remotePageId, remoteWorktreeId, runtimeEnvironmentId, stagedPage])

  // Keep the active local cross-host tab selected in the remote host's hidden worktree so its <webview> mounts at full size.
  useEffect(() => {
    if (!isActive || stagedPage || !remoteWorktreeId || !remotePageId) {
      return
    }
    void defaultSwitchRemoteTab(runtimeEnvironmentId, runtimeWorktree, remotePageId)
    const intervalId = window.setInterval(runPopupCheck, 2_500)
    return () => {
      window.clearInterval(intervalId)
      clearScheduledTimers()
    }
  }, [
    clearScheduledTimers,
    isActive,
    remotePageId,
    remoteWorktreeId,
    runPopupCheck,
    runtimeEnvironmentId,
    runtimeWorktree,
    stagedPage
  ])

  return {
    history: resolveRemoteBrowserPaneHistory(
      historyStateKnown,
      browserTab,
      remoteWorktreeId,
      localWorktreeId
    ),
    onAfterPointerRelease
  }
}
