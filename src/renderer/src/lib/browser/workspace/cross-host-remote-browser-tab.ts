import { toast } from 'sonner'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import { translate } from '@/i18n/i18n'
import { callRemoteRuntime } from '@/lib/agent-session/launch/cross-host/cross-host-stock-file-sync'
import { toRuntimeExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  BrowserLinkOpenContext,
  BrowserOpenOutcome
} from '../navigation/browser-link-destination'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import {
  ensureCrossHostRemotePopupBaseline,
  noteKnownCrossHostRemotePageId
} from '@/components/browser-pane/stream-remote/use-cross-host-remote-popup-sync'
import { useAppStore } from '@/store/index'
import type { TabSplitTarget } from '@/store/slices/tabs/tabs-slice-contract'
import { resolveRemoteBrowserWorktreeId } from './cross-host-remote-browser-hosts'

export {
  listPairedRemoteBrowserHosts,
  resetCrossHostRemoteBrowserCacheForTests,
  resolveActiveGroupRemoteEnvironmentId,
  resolveRemoteBrowserWorktreeId,
  usePairedRemoteBrowserHosts,
  type PairedRemoteBrowserHost
} from './cross-host-remote-browser-hosts'

export async function openCrossHostRemoteBrowserTabInLocalWorkspace(args: {
  localWorktreeId: string
  remoteEnvironmentId: string
  remoteEnvironmentName?: string
  url?: string
  title?: string
  targetGroupId?: string
  split?: TabSplitTarget
  afterTabId?: string
  activate?: boolean
  focusAddressBar?: boolean
}): Promise<string | null> {
  const initialState = useAppStore.getState()
  const targetUrl = args.url ?? initialState.browserDefaultUrl ?? 'about:blank'
  const provisionalPageId = createNonSecureContextUuid()
  const activate = args.activate !== false
  const hostName =
    args.remoteEnvironmentName ??
    initialState.runtimeEnvironments?.find((e) => e.id === args.remoteEnvironmentId)?.name ??
    args.remoteEnvironmentId

  const browserWorkspace = initialState.createBrowserTab(args.localWorktreeId, targetUrl, {
    activate,
    browserPageId: provisionalPageId,
    browserRuntimeEnvironmentId: args.remoteEnvironmentId,
    focusAddressBar: args.focusAddressBar ?? targetUrl === 'about:blank',
    title: args.title ?? translate('auto.store.slices.browser.d175274b6d', 'New Browser Tab'),
    ...(args.split ? { split: args.split } : { targetGroupId: args.targetGroupId }),
    ...(args.afterTabId ? { afterTabId: args.afterTabId } : {})
  })
  const localPageId =
    useAppStore.getState().browserPagesByWorkspace[browserWorkspace.id]?.[0]?.id ??
    provisionalPageId

  useAppStore.getState().setRemoteBrowserPageHandle(localPageId, {
    environmentId: args.remoteEnvironmentId,
    remotePageId: provisionalPageId,
    staged: true
  })

  try {
    let remoteWorktreeId = await resolveRemoteBrowserWorktreeId(
      args.localWorktreeId,
      args.remoteEnvironmentId
    )
    await ensureCrossHostRemotePopupBaseline(args.remoteEnvironmentId, remoteWorktreeId)
    let createReply = await callRemoteRuntime<{ browserPageId?: string }>(
      args.remoteEnvironmentId,
      'browser.tabCreate',
      {
        worktree: toRuntimeWorktreeSelector(remoteWorktreeId),
        url: targetUrl,
        activate: true,
        navigation: 'caller'
      }
    )
    if (
      !createReply.ok &&
      (createReply.code === 'selector_not_found' ||
        createReply.code === 'not_found' ||
        createReply.message.includes('selector_not_found'))
    ) {
      remoteWorktreeId = await resolveRemoteBrowserWorktreeId(
        args.localWorktreeId,
        args.remoteEnvironmentId,
        { forceRefresh: true }
      )
      await ensureCrossHostRemotePopupBaseline(args.remoteEnvironmentId, remoteWorktreeId)
      createReply = await callRemoteRuntime<{ browserPageId?: string }>(
        args.remoteEnvironmentId,
        'browser.tabCreate',
        {
          worktree: toRuntimeWorktreeSelector(remoteWorktreeId),
          url: targetUrl,
          activate: true,
          navigation: 'caller'
        }
      )
    }
    if (!createReply.ok || !createReply.result.browserPageId) {
      throw new Error(
        createReply.ok ? `Remote host ${hostName} returned no browserPageId` : createReply.message
      )
    }
    const remotePageId = createReply.result.browserPageId
    noteKnownCrossHostRemotePageId(args.remoteEnvironmentId, remoteWorktreeId, remotePageId)
    const latestState = useAppStore.getState()
    const stillOpen = (latestState.browserTabsByWorktree[args.localWorktreeId] ?? []).some(
      (tab) => tab.id === browserWorkspace.id
    )
    if (!stillOpen) {
      void callRemoteRuntime(args.remoteEnvironmentId, 'browser.tabClose', {
        worktree: toRuntimeWorktreeSelector(remoteWorktreeId),
        page: remotePageId
      }).catch(() => undefined)
      return null
    }

    latestState.setRemoteBrowserPageHandle(localPageId, {
      environmentId: args.remoteEnvironmentId,
      remotePageId,
      remoteWorktreeId
    })
    latestState.recordFeatureInteraction('browser-tab-created')
    return localPageId
  } catch (error) {
    const cleanupState = useAppStore.getState()
    cleanupState.removeRemoteBrowserPageHandle(localPageId)
    cleanupState.closeBrowserTab(browserWorkspace.id, { reason: 'cleanup' })
    const detail = error instanceof Error ? error.message : String(error)
    toast.error(`无法在 ${hostName} 上新建浏览器选项卡`, { description: detail })
    throw error
  }
}

export async function openInlineRemoteOwnedLinkInLocalWorkspace(
  request: {
    workspaceId: string
    url: string
    targetGroupId?: string
    split?: TabSplitTarget
    afterTabId?: string
    focusOnCreate?: boolean
    linkContext?: BrowserLinkOpenContext
    onLinkOutcome?: (outcome: BrowserOpenOutcome) => void
  },
  remoteEnvironmentId: string,
  title: string
): Promise<null> {
  const localPageId = await openCrossHostRemoteBrowserTabInLocalWorkspace({
    localWorktreeId: request.workspaceId,
    remoteEnvironmentId,
    url: request.url,
    title,
    targetGroupId: request.targetGroupId,
    split: request.split,
    afterTabId: request.afterTabId,
    activate: request.focusOnCreate !== false,
    focusAddressBar: false
  })
  if (localPageId && request.onLinkOutcome) {
    const state = useAppStore.getState()
    const workspace = (state.browserTabsByWorktree[request.workspaceId] ?? []).find((ws) =>
      (state.browserPagesByWorkspace[ws.id] ?? []).some((p) => p.id === localPageId)
    )
    const unified = workspace
      ? (state.unifiedTabsByWorktree[request.workspaceId] ?? []).find(
          (t) => t.contentType === 'browser' && t.entityId === workspace.id
        )
      : undefined
    if (workspace && unified) {
      request.onLinkOutcome({
        status: 'opened',
        result: {
          worktreeId: request.workspaceId,
          executionHostId: toRuntimeExecutionHostId(remoteEnvironmentId),
          browserWorkspaceId: workspace.id,
          browserPageId: localPageId,
          unifiedTabId: unified.id,
          groupId: unified.groupId
        }
      })
    }
  }
  return null
}
