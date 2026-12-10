// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fitRemoteViewportToHostCeiling,
  RemoteBrowserViewportUpdateTracker
} from './remote-browser-viewport-update-tracker'
import {
  adoptNewCrossHostRemotePopupTabs,
  ensureCrossHostRemotePopupBaseline,
  noteKnownCrossHostRemotePageId,
  resetCrossHostRemotePopupSyncForTests,
  resolveRemoteBrowserPaneHistory
} from './use-cross-host-remote-popup-sync'
import { runRemoteBrowserNavigationCommand } from './remote-browser-page-navigation-command'
import { createHarness } from './remote-browser-stream-lifecycle-test-harness'
import type {
  RemoteBrowserOperationToken,
  RemoteBrowserStreamSubscription,
  RemoteBrowserStreamToken
} from './remote-browser-stream-tokens'
import type { BrowserTabInfo } from '../../../../../shared/browser/runtime/runtime-browser-contracts'
import type { BrowserPage } from '../../../../../shared/browser/workspaces/browser-workspace-types'
import {
  resetCrossHostInlineSessionsForTests,
  registerCrossHostInlineSession
} from '@/lib/agent-session/launch/cross-host/cross-host-inline-session-registry'
import { useAppStore } from '@/store/index'

const rpcGotoMock = vi.hoisted(() =>
  vi.fn(async () => ({ url: 'https://example.test/next', title: 'Next' }))
)
const sendStructuredMock = vi.hoisted(() =>
  vi.fn(() => ({ outcome: Promise.resolve('recorded' as const) }))
)
const launchLifecycleMock = vi.hoisted(() =>
  vi.fn((): 'visibility-unknown' | 'pending' | null => 'visibility-unknown')
)

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: (...args: unknown[]) => rpcGotoMock(...(args as []))
}))

vi.mock(
  '@/components/native-chat/session/structured/delivery/structured-agent-session-message-sender',
  () => ({
    sendStructuredAgentSessionMessage: (...args: unknown[]) => sendStructuredMock(...(args as []))
  })
)

vi.mock('@/lib/agent-session/launch/structured-agent-session-launch-registry', () => ({
  getStructuredAgentSessionLaunchLifecycle: () => launchLifecycleMock()
}))

const { sendMessageToAgent } = await import('@/lib/agent-session/messaging/agent-message-send')

const STREAM_TOKEN: RemoteBrowserStreamToken = {
  tabId: 'tab-1',
  environmentId: 'env-us',
  remotePageId: 'remote-page-1',
  generation: 1,
  operationGeneration: 1
}

describe('cross-host remote browser resolution auto-adaptation, left-click popup sync & annotate delivery', () => {
  const initialStore = useAppStore.getState()

  beforeEach(() => {
    vi.useFakeTimers()
    resetCrossHostRemotePopupSyncForTests()
    resetCrossHostInlineSessionsForTests()
    rpcGotoMock.mockClear()
    sendStructuredMock.mockClear()
    launchLifecycleMock.mockReturnValue('visibility-unknown')
  })

  afterEach(() => {
    vi.useRealTimers()
    resetCrossHostRemotePopupSyncForTests()
    resetCrossHostInlineSessionsForTests()
    for (const pageId of Object.keys(useAppStore.getState().remoteBrowserPageHandlesByPageId)) {
      useAppStore.getState().removeRemoteBrowserPageHandle(pageId)
    }
    useAppStore.setState({
      repos: initialStore.repos,
      worktreesByRepo: initialStore.worktreesByRepo,
      unifiedTabsByWorktree: initialStore.unifiedTabsByWorktree,
      browserTabsByWorktree: initialStore.browserTabsByWorktree,
      browserPagesByWorkspace: initialStore.browserPagesByWorkspace
    })
  })

  it('fits any local window or split-pane size proportionally inside the remote host guest ceiling with zero aspect distortion', () => {
    const ceiling = { maxWidth: 1210, maxHeight: 828 }

    // Small pane stays 1:1 CSS pixels.
    expect(fitRemoteViewportToHostCeiling(900, 620, ceiling)).toEqual({ width: 900, height: 620 })

    // Full pane taller than 828 scales width proportionally so aspect ratio matches 1209/897 (0px dark bars).
    const fullFitted = fitRemoteViewportToHostCeiling(1209, 897, ceiling)
    expect(fullFitted).toEqual({ width: 1116, height: 828 })
    expect(Math.abs(fullFitted.width / fullFitted.height - 1209 / 897)).toBeLessThan(0.002)

    // Ultra-wide pane wider than 1210 and taller than 828 scales height proportionally to 16:9.
    const wideFitted = fitRemoteViewportToHostCeiling(1720, 940, ceiling)
    expect(wideFitted).toEqual({ width: 1210, height: 661 })
    expect(Math.abs(wideFitted.width / wideFitted.height - 1720 / 940)).toBeLessThan(0.002)

    // Narrow-tall split pane (left Claude chat + right remote browser) scales width proportionally.
    const splitFitted = fitRemoteViewportToHostCeiling(680, 960, ceiling)
    expect(splitFitted).toEqual({ width: 587, height: 828 })
    expect(Math.abs(splitFitted.width / splitFitted.height - 680 / 960)).toBeLessThan(0.002)
  })

  it('confirms host-clamped UpdateViewport responses by matching requestId without triggering a 10s stream teardown', async () => {
    const confirmed: RemoteBrowserStreamToken[] = []
    let fallbackCount = 0
    let sentRequestId: number | undefined
    const tracker = new RemoteBrowserViewportUpdateTracker((token) => confirmed.push(token))
    tracker.setConfirmed({ width: 800, height: 600 })

    const subscription: RemoteBrowserStreamSubscription = {
      token: STREAM_TOKEN,
      unsubscribe: () => {},
      updateViewport: (_size, _dsf, requestId) => {
        sentRequestId = requestId
        return Promise.resolve(true)
      }
    }

    expect(
      tracker.requestUpdate({
        current: subscription,
        pageId: 'remote-page-1',
        nextViewportSize: { width: 1209, height: 897 },
        deviceScaleFactor: 2,
        isCurrentSubscription: () => true,
        onFallback: () => {
          fallbackCount += 1
        }
      })
    ).toBe(true)

    // Stale requestId must still be rejected.
    expect(
      tracker.confirmFromEvent(STREAM_TOKEN, {
        type: 'viewportUpdated',
        viewportWidth: 1209,
        viewportHeight: 828,
        deviceScaleFactor: 2,
        mobile: false,
        requestId: (sentRequestId ?? 1) + 99
      })
    ).toBe(false)

    // Matching requestId with host-clamped height (828 < 897) confirms immediately and cancels the 10s fallback.
    expect(
      tracker.confirmFromEvent(STREAM_TOKEN, {
        type: 'viewportUpdated',
        viewportWidth: 1209,
        viewportHeight: 828,
        deviceScaleFactor: 2,
        mobile: false,
        requestId: sentRequestId
      })
    ).toBe(true)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(fallbackCount).toBe(0)
    expect(confirmed).toEqual([STREAM_TOKEN])
  })

  it('adopts newly opened target=_blank / window.open remote tabs into the local worktree while ignoring pre-existing and user-created tabs', async () => {
    useAppStore.setState({
      repos: [
        {
          id: 'repo-local',
          path: '/Users/local/proj',
          displayName: 'proj',
          badgeColor: '#000',
          addedAt: 1,
          executionHostId: 'local'
        }
      ],
      worktreesByRepo: {
        'repo-local': [
          {
            id: 'wt-local',
            repoId: 'repo-local',
            path: '/Users/local/proj',
            head: 'abc',
            branch: 'main',
            isBare: false,
            isMainWorktree: true,
            displayName: 'main',
            comment: '',
            linkedIssue: null,
            linkedLinearIssue: null,
            linkedPR: null,
            isArchived: false,
            isUnread: false,
            isPinned: false,
            sortOrder: 0,
            lastActivityAt: 1
          }
        ]
      }
    })

    const sourceWs = useAppStore
      .getState()
      .createBrowserTab('wt-local', 'https://example.test/start', {
        activate: true,
        browserPageId: 'local-page-main',
        browserRuntimeEnvironmentId: 'env-us',
        title: 'Start'
      })
    useAppStore.getState().setRemoteBrowserPageHandle('local-page-main', {
      environmentId: 'env-us',
      remotePageId: 'remote-page-main',
      remoteWorktreeId: 'wt-remote-mirror'
    })

    let remoteTabs: BrowserTabInfo[] = [
      {
        browserPageId: 'pre-existing-unrelated',
        index: 0,
        active: false,
        url: 'https://my.racknerd.com/clientarea.php',
        title: 'Client Area'
      },
      {
        browserPageId: 'remote-page-main',
        index: 1,
        active: true,
        url: 'https://example.test/start',
        title: 'Start'
      }
    ]
    const fetchTabList = vi.fn(async () => ({ tabs: remoteTabs }))

    await ensureCrossHostRemotePopupBaseline('env-us', 'wt-remote-mirror', fetchTabList)

    // Pre-existing tabs must not be adopted.
    const firstPass = await adoptNewCrossHostRemotePopupTabs({
      localWorktreeId: 'wt-local',
      sourceWorkspaceId: sourceWs.id,
      runtimeEnvironmentId: 'env-us',
      remoteWorktreeId: 'wt-remote-mirror',
      runtimeWorktree: 'id:wt-remote-mirror',
      fetchTabList
    })
    expect(firstPass).toEqual([])

    // Deliberately created + tab registered via noteKnownCrossHostRemotePageId must not be double-adopted,
    // while an unsolicited target=_blank popup ('remote-popup-ctrl') MUST be adopted right into wt-local
    // even when paired-runtime background layout sync already mirrored its handle under remoteTabPageId!
    useAppStore.getState().setRemoteBrowserPageHandle('remote-popup-ctrl', {
      environmentId: 'env-us',
      remotePageId: 'remote-popup-ctrl',
      browserProfileId: 'default'
    })
    noteKnownCrossHostRemotePageId('env-us', 'wt-remote-mirror', 'remote-manual-plus')
    remoteTabs = [
      ...remoteTabs,
      {
        browserPageId: 'remote-manual-plus',
        index: 2,
        active: false,
        url: 'about:blank',
        title: 'New Browser Tab'
      },
      {
        browserPageId: 'remote-popup-ctrl',
        index: 3,
        // Remote host sets active=false for RPC-injected clicks so its own desktop doesn't jump;
        // the client's local worktree MUST still activate the newly opened popup tab!
        active: false,
        url: 'https://ctrl.racknerd.com:5656/login.php',
        title: 'SolusVM Control Panel'
      }
    ]

    const switchRemoteTab = vi.fn(async () => undefined)
    const adopted = await adoptNewCrossHostRemotePopupTabs({
      localWorktreeId: 'wt-local',
      sourceWorkspaceId: sourceWs.id,
      runtimeEnvironmentId: 'env-us',
      remoteWorktreeId: 'wt-remote-mirror',
      runtimeWorktree: 'id:wt-remote-mirror',
      sourceRemotePageId: 'remote-page-main',
      fetchTabList,
      switchRemoteTab
    })
    expect(adopted).toHaveLength(1)
    expect(switchRemoteTab).toHaveBeenCalledWith(
      'env-us',
      'id:wt-remote-mirror',
      'remote-popup-ctrl'
    )
    const adoptedLocalPageId = adopted[0]!
    expect(useAppStore.getState().remoteBrowserPageHandlesByPageId[adoptedLocalPageId]).toEqual({
      environmentId: 'env-us',
      remotePageId: 'remote-popup-ctrl',
      remoteWorktreeId: 'wt-remote-mirror'
    })
    const activeBrowserWsId = useAppStore.getState().activeBrowserTabIdByWorktree['wt-local']
    expect(activeBrowserWsId).not.toBe(sourceWs.id)
  })

  it('always clears paneBusy after navigation even if a concurrent viewport resize bumped operationGeneration', async () => {
    const harness = createHarness()
    harness.lifecycle.tokens.setRemotePage('remote-page-1')
    const busyStates: boolean[] = []
    let tokenStillCurrent = true
    const opToken: RemoteBrowserOperationToken = {
      tabId: 'page-1',
      environmentId: 'env-1',
      remotePageId: 'remote-page-1',
      generation: 1
    }
    const browserTab: BrowserPage = {
      id: 'page-1',
      workspaceId: 'ws-1',
      worktreeId: 'wt-1',
      url: 'https://example.test/start',
      title: 'Start',
      loading: false,
      faviconUrl: null,
      canGoBack: false,
      canGoForward: false,
      loadError: null,
      createdAt: 1
    }

    rpcGotoMock.mockImplementationOnce(async () => {
      // Simulate a concurrent resize retiring operationGeneration while browser.goto is finishing.
      tokenStillCurrent = false
      return { url: 'https://example.test/next', title: 'Next' }
    })

    await runRemoteBrowserNavigationCommand(
      {
        browserTab,
        stagedPage: false,
        lifecycle: harness.lifecycle,
        runtimeWorktree: 'id:wt-1',
        runtimeTarget: () => ({ kind: 'environment', environmentId: 'env-1' }),
        createRemoteOperationToken: () => opToken,
        isCurrentRemoteOperationToken: () => tokenStillCurrent,
        closeMissingRemotePage: () => {},
        onUpdatePageState: () => {},
        setPaneNotice: () => {},
        setPaneBusy: (busy) => busyStates.push(busy),
        navigationSequence: { current: 0 },
        applyRemoteTabMetadata: () => {}
      },
      'browser.goto',
      'https://example.test/next'
    )

    expect(busyStates).toEqual([true, false])
  })

  it('delivers browser annotations to an inline cross-host Claude session without refusing on visibility-unknown', async () => {
    registerCrossHostInlineSession({
      sessionId: 'sess-inline-claude',
      tabId: 'tab-inline-claude',
      localWorktreeId: 'wt-local',
      localWorktreePath: '/Users/local/proj',
      localRepoId: 'repo-local',
      remoteEnvironmentId: 'env-us',
      remoteEnvironmentName: 'us-macmini',
      remoteExecutionHostId: 'runtime:env-us',
      remoteWorktreeId: 'wt-remote',
      remoteWorktreePath: '/Users/happy/proj',
      remoteRepoId: 'repo-remote',
      createdAt: Date.now()
    })

    useAppStore.getState().createUnifiedTab('wt-local', 'agent-session', {
      id: 'tab-inline-claude',
      entityId: 'sess-inline-claude',
      label: 'Claude · us-macmini'
    })

    const result = await sendMessageToAgent({
      worktreeId: 'wt-local',
      target: { kind: 'structured-session', sessionId: 'sess-inline-claude' },
      prompt: 'Fix button #submit margin on https://example.test'
    })

    expect(result).toEqual({ status: 'sent' })
    expect(sendStructuredMock).toHaveBeenCalledTimes(1)
    // Pure remote workspace tabs honor mirrored historyStateKnown; inline cross-host tabs in local worktrees keep arrows enabled.
    expect(
      resolveRemoteBrowserPaneHistory(
        true,
        { canGoBack: false, canGoForward: false },
        'wt-remote-mirror',
        'wt-local'
      )
    ).toEqual({ canGoBack: true, canGoForward: true })
    expect(
      resolveRemoteBrowserPaneHistory(
        true,
        { canGoBack: false, canGoForward: false },
        undefined,
        'wt-remote-mirror'
      )
    ).toEqual({ canGoBack: false, canGoForward: false })
  })
})
