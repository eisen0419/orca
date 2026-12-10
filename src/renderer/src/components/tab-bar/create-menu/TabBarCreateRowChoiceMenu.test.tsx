// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Laptop, Server } from 'lucide-react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getCrossHostInlineSessionsForLocalWorktree,
  registerCrossHostInlineSession,
  resetCrossHostInlineSessionsForTests
} from '@/lib/agent-session/launch/cross-host/cross-host-inline-session-registry'
import { listPairedRemoteBrowserHosts } from '@/lib/browser/workspace/cross-host-remote-browser-tab'
import type { AppState } from '@/store/types'
import { buildTabCreateMenuOptions } from './tab-create-menu-options'
import { TabBarCreateRowChoiceMenu } from './TabBarCreateRowChoiceMenu'

describe('New Browser Tab local vs paired remote host choice', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('lists paired remote browser hosts sorted with alwaysOn first on local worktrees and none on pure remote worktrees', () => {
    const localState = {
      repos: [{ id: 'repo-local', executionHostId: 'local' }],
      worktreesByRepo: {
        'repo-local': [{ id: 'wt-local', repoId: 'repo-local', executionHostId: 'local' }]
      },
      folderWorkspaces: [],
      runtimeEnvironments: [
        { id: 'env-aux', name: 'aux-host', alwaysOn: false },
        { id: 'env-us', name: 'us-macmini', alwaysOn: true }
      ],
      removedRuntimeEnvironmentIds: new Set<string>()
    } as unknown as AppState

    expect(listPairedRemoteBrowserHosts(localState, 'wt-local')).toEqual([
      { id: 'env-us', name: 'us-macmini', alwaysOn: true },
      { id: 'env-aux', name: 'aux-host', alwaysOn: false }
    ])

    const remoteState = {
      ...localState,
      repos: [{ id: 'repo-remote', executionHostId: 'runtime:env-us' }],
      worktreesByRepo: {
        'repo-remote': [
          { id: 'wt-remote', repoId: 'repo-remote', executionHostId: 'runtime:env-us' }
        ]
      }
    } as unknown as AppState

    expect(listPairedRemoteBrowserHosts(remoteState, 'wt-remote')).toEqual([])
  })

  it('adds both Local and us-macmini browser options to + menu search options when paired hosts exist', () => {
    const options = buildTabCreateMenuOptions({
      terminalOnly: false,
      hasNewBrowser: true,
      hasNewMarkdown: false,
      hasOpenMarkdown: false,
      hasSimulator: false,
      simulatorIsGoTo: false,
      pairedBrowserHosts: [{ id: 'env-us', name: 'us-macmini' }]
    })

    const browserOpts = options.filter(
      (opt) => opt.kind === 'new-browser' || opt.kind === 'new-remote-browser'
    )
    expect(browserOpts.map((opt) => ({ id: opt.id, kind: opt.kind, label: opt.label }))).toEqual([
      {
        id: 'new-browser',
        kind: 'new-browser',
        label: expect.stringContaining('（本地）')
      },
      {
        id: 'new-remote-browser:env-us',
        kind: 'new-remote-browser',
        label: expect.stringContaining('us-macmini')
      }
    ])
  })

  it('renders local vs us-macmini choices in TabBarCreateRowChoiceMenu and dispatches the clicked choice', () => {
    const pickedIds: string[] = []
    const onDismiss = vi.fn()
    const choices = [
      {
        id: 'local',
        label: '本地新建',
        ariaLabel: '本地新建浏览器',
        badge: '本机',
        icon: <Laptop className="size-3.5" />,
        showItemShortcut: true,
        run: () => pickedIds.push('local')
      },
      {
        id: 'remote-env-us',
        label: 'us-macmini 上新建',
        ariaLabel: '在 us-macmini 上新建浏览器',
        badge: '推荐 · 远端',
        icon: <Server className="size-3.5" />,
        run: () => pickedIds.push('remote-env-us')
      }
    ]

    act(() => {
      root.render(
        <TabBarCreateRowChoiceMenu
          choices={choices}
          preferredChoiceId="remote-env-us"
          onPick={(choice) => choice.run()}
          onDismiss={onDismiss}
        />
      )
    })

    expect(container.textContent).toContain('本地新建')
    expect(container.textContent).toContain('us-macmini 上新建')

    const remoteBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="new-browser-choice-remote-env-us"]'
    )
    expect(remoteBtn).not.toBeNull()
    act(() => {
      remoteBtn?.click()
    })
    expect(pickedIds).toEqual(['remote-env-us'])
  })

  it('orders inline session bindings newest-first so deleted older remote worktrees are never picked ahead of live sessions', () => {
    resetCrossHostInlineSessionsForTests()
    registerCrossHostInlineSession({
      sessionId: 'sess-old',
      tabId: 'tab-old',
      localWorktreeId: 'wt-local',
      localWorktreePath: '/tmp/wt-local',
      localRepoId: 'repo-local',
      remoteEnvironmentId: 'env-us',
      remoteEnvironmentName: 'us-macmini',
      remoteExecutionHostId: 'runtime:env-us',
      remoteWorktreeId: 'wt-deleted-old',
      remoteWorktreePath: '/Users/happy/orca/projects/old',
      remoteRepoId: 'repo-old',
      createdAt: 100
    })
    registerCrossHostInlineSession({
      sessionId: 'sess-live',
      tabId: 'tab-live',
      localWorktreeId: 'wt-local',
      localWorktreePath: '/tmp/wt-local',
      localRepoId: 'repo-local',
      remoteEnvironmentId: 'env-us',
      remoteEnvironmentName: 'us-macmini',
      remoteExecutionHostId: 'runtime:env-us',
      remoteWorktreeId: 'wt-live-new',
      remoteWorktreePath: '/Users/happy/orca/projects/new',
      remoteRepoId: 'repo-new',
      createdAt: 200
    })
    const matches = getCrossHostInlineSessionsForLocalWorktree('wt-local')
    expect(matches.map((m) => m.remoteWorktreeId)).toEqual(['wt-live-new', 'wt-deleted-old'])
    resetCrossHostInlineSessionsForTests()
  })
})
