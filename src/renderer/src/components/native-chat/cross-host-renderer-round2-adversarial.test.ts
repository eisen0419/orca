import { afterEach, expect, it, vi } from 'vitest'
import { BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES } from '../../../../shared/browser/client-hosting/browser-client-hosting-eligibility'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import {
  environment,
  status
} from '@/components/sidebar/worktree-list/listing/host-status-test-fixtures'
import {
  makeRepo,
  makeWorktree
} from '@/components/worktree-jump/worktree-jump-palette-test-fixtures'
import {
  openAppHttpLinkFromAnchor,
  registerAppHttpLinkStateAccessor
} from '@/lib/browser/navigation/app-http-link-open'
import { isSshDeploymentClientBrowserRoute } from '@/lib/browser/workspace/workspace-browser-route-eligibility'
import { openWorkspaceBrowserTab } from '@/lib/browser/workspace/workspace-browser-tab-open'
import { getClientCreationActionPolicy } from '@/lib/workspace/creation/surface-policy/client-creation-action-policy'
import { useAppStore } from '@/store/index'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('prevents default <a target="_blank"> Cmd/Ctrl/Shift clicks in remote runtime workspaces so Electron never opens local external browser', () => {
  const runtime = environment('peer-mini')
  const repo = { ...makeRepo(), executionHostId: 'runtime:peer-mini' as const }
  const tree = makeWorktree(`${repo.id}::/work`, 'Work', {
    hostId: repo.executionHostId,
    runtimeOwnerEnvironmentId: runtime.id,
    path: '/work'
  })
  const statuses = new Map([
    [
      runtime.id,
      {
        status: {
          ...status(runtime.id),
          capabilities: [...BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES]
        },
        checkedAt: 1
      }
    ]
  ])
  const state = {
    ...useAppStore.getInitialState(),
    activeWorktreeId: tree.id,
    repos: [repo],
    worktreesByRepo: { [repo.id]: [tree] },
    runtimeEnvironments: [runtime],
    runtimeStatusByEnvironmentId: statuses,
    settings: getDefaultSettings('/fixture')
  }
  registerAppHttpLinkStateAccessor(() => state)

  for (const mod of [
    { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
    { metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
    { metaKey: false, ctrlKey: false, shiftKey: true, altKey: false }
  ]) {
    const preventDefault = vi.fn()
    openAppHttpLinkFromAnchor(
      {
        ...mod,
        button: 0,
        preventDefault,
        currentTarget: {
          protocol: 'https:',
          href: 'https://example.invalid/fingerprint-check'
        } as HTMLAnchorElement
      },
      tree.id
    )
    expect(preventDefault).toHaveBeenCalledTimes(1)
  }
})

it('blocks SSH-deployed paired runtime workspaces from falling back to local-client desktop browser tabs', async () => {
  vi.stubGlobal('__ORCA_WEB_CLIENT__', false)
  const runtime = {
    ...environment('ssh-peer'),
    orcadDeployment: {
      kind: 'ssh' as const,
      sshTargetId: 'ssh-1',
      sshTargetGeneration: 1,
      localPort: 6768,
      remotePort: 6768
    }
  }
  const repo = { ...makeRepo(), executionHostId: 'runtime:ssh-peer' as const }
  const tree = makeWorktree(`${repo.id}::/work`, 'Work', {
    hostId: repo.executionHostId,
    runtimeOwnerEnvironmentId: runtime.id,
    path: '/work'
  })
  const statuses = new Map([
    [
      runtime.id,
      {
        status: {
          ...status(runtime.id),
          capabilities: [...BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES]
        },
        checkedAt: 1
      }
    ]
  ])
  const state = {
    ...useAppStore.getInitialState(),
    repos: [repo],
    worktreesByRepo: { [repo.id]: [tree] },
    runtimeEnvironments: [runtime],
    runtimeStatusByEnvironmentId: statuses,
    settings: {
      ...getDefaultSettings('/fixture'),
      openLinksInApp: true,
      sshTargets: [
        { id: 'ssh-1', name: 'SSH Peer', host: '10.0.0.9', browserRouting: 'this-device' }
      ]
    } as unknown as ReturnType<typeof getDefaultSettings>
  }
  vi.spyOn(useAppStore, 'getState').mockReturnValue(state)
  const localCreate = vi.spyOn(state, 'createBrowserTab').mockImplementation(() => {
    throw new Error('Leaked to local desktop browser tab')
  })

  expect(getClientCreationActionPolicy(state, tree.id, statuses)['managed-browser']).toMatchObject({
    state: 'hidden'
  })

  expect(
    isSshDeploymentClientBrowserRoute(
      state,
      { state: 'enabled', provider: 'local-client' },
      { executionHostId: 'runtime:ssh-peer', runtimeEnvironmentId: 'ssh-peer' } as never,
      tree.id,
      'ssh-peer',
      true
    )
  ).toBe(false)

  await expect(
    openWorkspaceBrowserTab({
      workspaceId: tree.id,
      url: 'https://example.invalid/',
      intent: { kind: 'url' },
      allowSshDeviceBrowser: true
    })
  ).rejects.toThrow()
  expect(localCreate).not.toHaveBeenCalled()
})
