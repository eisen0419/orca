import { useCallback, useEffect, useRef } from 'react'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { BrowserTabInfo } from '../../../../../shared/browser/runtime/runtime-browser-contracts'
import { isFloatingWorkspaceId } from '../../../../../shared/workspace/identity/floating-workspace-worktree'
import { translate } from '@/i18n/i18n'
import { runtimeEnvironmentIdOrLocalUnlessTwin } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import { useAppStore } from '@/store/index'

type RemoteWorktreePopupTracker = {
  initialized: boolean
  initPromise: Promise<void> | null
  knownRemotePageIds: Set<string>
  pollInFlight: boolean
}

export type RemoteTabListFetcher = (
  environmentId: string,
  runtimeWorktree: string
) => Promise<{ tabs?: readonly BrowserTabInfo[] } | null>

const popupTrackersByRemoteWorktree = new Map<string, RemoteWorktreePopupTracker>()

function trackerKey(environmentId: string, remoteWorktreeId: string): string {
  return `${environmentId}::${remoteWorktreeId}`
}

function getOrCreateTracker(
  environmentId: string,
  remoteWorktreeId: string
): RemoteWorktreePopupTracker {
  const key = trackerKey(environmentId, remoteWorktreeId)
  let entry = popupTrackersByRemoteWorktree.get(key)
  if (!entry) {
    entry = {
      initialized: false,
      initPromise: null,
      knownRemotePageIds: new Set<string>(),
      pollInFlight: false
    }
    popupTrackersByRemoteWorktree.set(key, entry)
  }
  return entry
}

const defaultFetchRemoteTabList: RemoteTabListFetcher = (environmentId, runtimeWorktree) =>
  callRuntimeRpc<{ tabs?: readonly BrowserTabInfo[] }>(
    { kind: 'environment', environmentId },
    'browser.tabList',
    { worktree: runtimeWorktree },
    { timeoutMs: 8_000, suppressFeatureInteraction: true, background: true }
  )

export function resetCrossHostRemotePopupSyncForTests(): void {
  popupTrackersByRemoteWorktree.clear()
}

export function noteKnownCrossHostRemotePageId(
  environmentId: string,
  remoteWorktreeId: string,
  remotePageId: string
): void {
  if (!environmentId || !remoteWorktreeId || !remotePageId) {
    return
  }
  const entry = getOrCreateTracker(environmentId, remoteWorktreeId)
  entry.knownRemotePageIds.add(remotePageId)
}

export async function ensureCrossHostRemotePopupBaseline(
  environmentId: string,
  remoteWorktreeId: string,
  fetchTabList: RemoteTabListFetcher = defaultFetchRemoteTabList
): Promise<void> {
  if (!environmentId || !remoteWorktreeId) {
    return
  }
  const entry = getOrCreateTracker(environmentId, remoteWorktreeId)
  for (const handle of Object.values(useAppStore.getState().remoteBrowserPageHandlesByPageId)) {
    if (handle.environmentId === environmentId && handle.remotePageId) {
      entry.knownRemotePageIds.add(handle.remotePageId)
    }
  }
  if (entry.initialized) {
    return
  }
  if (entry.initPromise) {
    return entry.initPromise
  }
  const selector = toRuntimeWorktreeSelector(remoteWorktreeId)
  entry.initPromise = (async () => {
    try {
      const response = await fetchTabList(environmentId, selector)
      for (const tab of response?.tabs ?? []) {
        if (tab.browserPageId) {
          entry.knownRemotePageIds.add(tab.browserPageId)
        }
      }
      entry.initialized = true
    } catch {
      // Leave uninitialized so the next check retries once transport is healthy.
    } finally {
      entry.initPromise = null
    }
  })()
  return entry.initPromise
}

export async function adoptNewCrossHostRemotePopupTabs(args: {
  localWorktreeId: string
  sourceWorkspaceId: string
  runtimeEnvironmentId: string
  remoteWorktreeId: string
  runtimeWorktree: string
  fetchTabList?: RemoteTabListFetcher
}): Promise<string[]> {
  const {
    localWorktreeId,
    sourceWorkspaceId,
    runtimeEnvironmentId,
    remoteWorktreeId,
    runtimeWorktree,
    fetchTabList = defaultFetchRemoteTabList
  } = args
  if (
    !localWorktreeId ||
    isFloatingWorkspaceId(localWorktreeId) ||
    !runtimeEnvironmentId ||
    !remoteWorktreeId
  ) {
    return []
  }
  const initialState = useAppStore.getState()
  if (runtimeEnvironmentIdOrLocalUnlessTwin(initialState, localWorktreeId) !== null) {
    return []
  }
  const entry = getOrCreateTracker(runtimeEnvironmentId, remoteWorktreeId)
  if (!entry.initialized) {
    await ensureCrossHostRemotePopupBaseline(runtimeEnvironmentId, remoteWorktreeId, fetchTabList)
    return []
  }
  if (entry.pollInFlight) {
    return []
  }
  entry.pollInFlight = true
  try {
    const response = await fetchTabList(runtimeEnvironmentId, runtimeWorktree)
    const tabs = response?.tabs ?? []
    const adoptedLocalPageIds: string[] = []
    for (const remoteTab of tabs) {
      const remoteTabPageId = remoteTab.browserPageId
      if (!remoteTabPageId || entry.knownRemotePageIds.has(remoteTabPageId)) {
        continue
      }
      entry.knownRemotePageIds.add(remoteTabPageId)
      const state = useAppStore.getState()
      const alreadyBound = Object.values(state.remoteBrowserPageHandlesByPageId).some(
        (handle) =>
          handle.environmentId === runtimeEnvironmentId && handle.remotePageId === remoteTabPageId
      )
      if (alreadyBound) {
        continue
      }
      const localTabs = state.unifiedTabsByWorktree[localWorktreeId] ?? []
      if (localTabs.length === 0) {
        continue
      }
      const sourceUnifiedTab = localTabs.find(
        (tab) => tab.contentType === 'browser' && tab.entityId === sourceWorkspaceId
      )
      const provisionalLocalId = createNonSecureContextUuid()
      const initialUrl = remoteTab.url || 'about:blank'
      const initialTitle =
        remoteTab.title?.trim() ||
        translate('auto.store.slices.browser.d175274b6d', 'New Browser Tab')
      const createdWorkspace = state.createBrowserTab(localWorktreeId, initialUrl, {
        activate: remoteTab.active !== false,
        browserPageId: provisionalLocalId,
        browserRuntimeEnvironmentId: runtimeEnvironmentId,
        focusAddressBar: false,
        title: initialTitle,
        ...(sourceUnifiedTab
          ? { targetGroupId: sourceUnifiedTab.groupId, afterTabId: sourceUnifiedTab.id }
          : {})
      })
      const finalLocalPageId =
        useAppStore.getState().browserPagesByWorkspace[createdWorkspace.id]?.[0]?.id ??
        provisionalLocalId
      useAppStore.getState().setRemoteBrowserPageHandle(finalLocalPageId, {
        environmentId: runtimeEnvironmentId,
        remotePageId: remoteTabPageId,
        remoteWorktreeId
      })
      adoptedLocalPageIds.push(finalLocalPageId)
    }
    return adoptedLocalPageIds
  } catch {
    return []
  } finally {
    entry.pollInFlight = false
  }
}

export function useCrossHostRemotePopupSync(args: {
  localWorktreeId: string
  sourceWorkspaceId: string
  runtimeEnvironmentId: string
  remoteWorktreeId: string | null | undefined
  runtimeWorktree: string
  remotePageId: string | null
  stagedPage: boolean
  isActive: boolean
}): (button: 'left' | 'middle' | 'right') => void {
  const {
    localWorktreeId,
    sourceWorkspaceId,
    runtimeEnvironmentId,
    remoteWorktreeId,
    runtimeWorktree,
    remotePageId,
    stagedPage,
    isActive
  } = args
  const timersRef = useRef<number[]>([])

  const clearScheduledTimers = useCallback((): void => {
    for (const timerId of timersRef.current) {
      window.clearTimeout(timerId)
    }
    timersRef.current = []
  }, [])

  const runPopupCheck = useCallback((): void => {
    if (stagedPage || !remoteWorktreeId || !remotePageId) {
      return
    }
    void adoptNewCrossHostRemotePopupTabs({
      localWorktreeId,
      sourceWorkspaceId,
      runtimeEnvironmentId,
      remoteWorktreeId,
      runtimeWorktree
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
      for (const delayMs of [140, 650]) {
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

  useEffect(() => {
    if (!isActive || stagedPage || !remoteWorktreeId || !remotePageId) {
      return
    }
    const intervalId = window.setInterval(runPopupCheck, 2_500)
    return () => {
      window.clearInterval(intervalId)
      clearScheduledTimers()
    }
  }, [clearScheduledTimers, isActive, remotePageId, remoteWorktreeId, runPopupCheck, stagedPage])

  return onAfterPointerRelease
}
