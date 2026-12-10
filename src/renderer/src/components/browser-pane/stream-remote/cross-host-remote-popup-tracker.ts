import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { BrowserTabInfo } from '../../../../../shared/browser/runtime/runtime-browser-contracts'
import { isFloatingWorkspaceId } from '../../../../../shared/workspace/identity/floating-workspace-worktree'
import { translate } from '@/i18n/i18n'
import { callRemoteRuntime } from '@/lib/agent-session/launch/cross-host/cross-host-stock-file-sync'
import { runtimeEnvironmentIdOrLocalUnlessTwin } from '@/lib/workspace/ownership/worktree-runtime-owner'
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

export type RemoteTabSwitcher = (
  environmentId: string,
  runtimeWorktree: string,
  remotePageId: string
) => Promise<void>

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

export const defaultFetchRemoteTabList: RemoteTabListFetcher = async (
  environmentId,
  runtimeWorktree
) => {
  const reply = await callRemoteRuntime<{ tabs?: readonly BrowserTabInfo[] }>(
    environmentId,
    'browser.tabList',
    { worktree: runtimeWorktree },
    8_000
  )
  if (!reply.ok) {
    throw new Error(reply.message)
  }
  return reply.result
}

export const defaultSwitchRemoteTab: RemoteTabSwitcher = async (
  environmentId,
  runtimeWorktree,
  remotePageId
) => {
  await callRemoteRuntime(
    environmentId,
    'browser.tabSwitch',
    { worktree: runtimeWorktree, page: remotePageId },
    8_000
  ).catch(() => undefined)
}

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
    if (
      handle.environmentId === environmentId &&
      handle.remoteWorktreeId === remoteWorktreeId &&
      handle.remotePageId
    ) {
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
  sourceRemotePageId?: string | null
  fetchTabList?: RemoteTabListFetcher
  switchRemoteTab?: RemoteTabSwitcher
}): Promise<string[]> {
  const {
    localWorktreeId,
    sourceWorkspaceId,
    runtimeEnvironmentId,
    remoteWorktreeId,
    runtimeWorktree,
    sourceRemotePageId,
    fetchTabList = defaultFetchRemoteTabList,
    switchRemoteTab = defaultSwitchRemoteTab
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
  if (!entry.initialized && entry.initPromise) {
    await entry.initPromise
  }
  if (entry.pollInFlight) {
    return []
  }
  entry.pollInFlight = true
  try {
    const response = await fetchTabList(runtimeEnvironmentId, runtimeWorktree)
    const tabs = response?.tabs ?? []
    if (!entry.initialized) {
      const sourceIdx = sourceRemotePageId
        ? tabs.findIndex((t) => t.browserPageId === sourceRemotePageId)
        : -1
      if (sourceIdx >= 0) {
        for (let i = 0; i <= sourceIdx; i += 1) {
          const id = tabs[i]?.browserPageId
          if (id) {
            entry.knownRemotePageIds.add(id)
          }
        }
        entry.initialized = true
      } else {
        for (const tab of tabs) {
          if (tab.browserPageId) {
            entry.knownRemotePageIds.add(tab.browserPageId)
          }
        }
        entry.initialized = true
        return []
      }
    }
    const adoptedLocalPageIds: string[] = []
    for (const remoteTab of tabs) {
      const remoteTabPageId = remoteTab.browserPageId
      if (!remoteTabPageId || entry.knownRemotePageIds.has(remoteTabPageId)) {
        continue
      }
      entry.knownRemotePageIds.add(remoteTabPageId)
      const state = useAppStore.getState()
      const localBrowserWorkspaces = state.browserTabsByWorktree[localWorktreeId] ?? []
      const alreadyBoundInLocalWorktree = localBrowserWorkspaces.some((ws) =>
        (state.browserPagesByWorkspace[ws.id] ?? []).some((page) => {
          const handle = state.remoteBrowserPageHandlesByPageId[page.id]
          return (
            (handle?.environmentId === runtimeEnvironmentId &&
              handle.remotePageId === remoteTabPageId) ||
            page.remoteBrowserPageId === remoteTabPageId
          )
        })
      )
      if (alreadyBoundInLocalWorktree) {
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
        activate: true,
        browserPageId: provisionalLocalId,
        browserRuntimeEnvironmentId: runtimeEnvironmentId,
        focusAddressBar: false,
        title: initialTitle,
        ...(sourceUnifiedTab ? { afterTabId: sourceUnifiedTab.id } : {})
      })
      const stagedLocalPageId =
        useAppStore.getState().browserPagesByWorkspace[createdWorkspace.id]?.[0]?.id ??
        provisionalLocalId
      useAppStore.getState().setRemoteBrowserPageHandle(stagedLocalPageId, {
        environmentId: runtimeEnvironmentId,
        remotePageId: provisionalLocalId,
        remoteWorktreeId,
        staged: true
      })
      await switchRemoteTab(runtimeEnvironmentId, runtimeWorktree, remoteTabPageId)
      const finalLocalPageId =
        useAppStore.getState().browserPagesByWorkspace[createdWorkspace.id]?.[0]?.id ??
        stagedLocalPageId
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
