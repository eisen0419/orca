import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  environment,
  status
} from '@/components/sidebar/worktree-list/listing/host-status-test-fixtures'
import { BROWSER_SCREENCAST_RUNTIME_CAPABILITY } from '../../../../../shared/browser/runtime/browser-runtime-capabilities'
import { BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES } from '../../../../../shared/browser/client-hosting/browser-client-hosting-eligibility'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import { useServerPageOpenExternalResolver } from '@/components/browser-pane/describe-page/use-server-page-open-external'
import {
  getClientCreationActionPolicy,
  runtimeHostsPagesOnThisDesktop
} from '../../workspace/creation/surface-policy/client-creation-action-policy'
import type { AppState } from '@/store/types'
import type { RuntimeStatuses } from '@/store/slices/runtime-status/views/runtime-status-subscriptions'
import {
  httpLinkActionDestinationsFor,
  httpLinkDirectClickDestination
} from './http-link-destinations'
import {
  openOwnedHttpLink,
  registerHttpLinkStoreAccessor,
  registerWorkspaceHttpLinkBrowserOpener,
  type HttpLinkStoreState
} from './http-link-routing'

describe('cross-host browser fingerprint isolation fence', () => {
  afterEach(() => {
    registerWorkspaceHttpLinkBrowserOpener(null)
    vi.restoreAllMocks()
  })

  it('defaults browserClientHostedRemoteEnabled to false for server-side isolation', () => {
    const defaults = getDefaultSettings('/Users/fixture')
    expect(defaults.browserClientHostedRemoteEnabled).toBe(false)
  })

  it('never hosts paired remote runtime pages on this desktop even if client preference or legacy setting is set', () => {
    const remoteEnv = environment('env-remote')
    const statuses: RuntimeStatuses = new Map([
      [
        'env-remote',
        {
          status: {
            ...status('env-remote'),
            capabilities: [
              ...BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES,
              BROWSER_SCREENCAST_RUNTIME_CAPABILITY
            ]
          },
          checkedAt: 1
        }
      ]
    ])
    expect(
      runtimeHostsPagesOnThisDesktop(
        {
          runtimeEnvironments: [remoteEnv],
          settings: { browserClientHostedRemoteEnabled: true }
        },
        'env-remote',
        statuses,
        'client'
      )
    ).toBe(false)
  })

  it('fails closed instead of falling back to local desktop <webview> when a paired host cannot stream, while keeping local workspaces native', () => {
    const baseState = {
      repos: [{ id: 'repo-1', executionHostId: 'runtime:env-remote' }],
      worktreesByRepo: {
        'repo-1': [{ id: 'wt-remote', repoId: 'repo-1', executionHostId: 'runtime:env-remote' }]
      },
      folderWorkspaces: [],
      runtimeEnvironments: [environment('env-remote')],
      settings: { browserClientHostedRemoteEnabled: true }
    } as unknown as AppState

    const incapableStatuses: RuntimeStatuses = new Map([
      [
        'env-remote',
        {
          status: {
            ...status('env-remote'),
            capabilities: [...BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES]
          },
          checkedAt: 1
        }
      ]
    ])

    expect(
      getClientCreationActionPolicy(baseState, 'wt-remote', incapableStatuses)['managed-browser']
    ).toMatchObject({
      state: 'hidden'
    })

    const localState = {
      ...baseState,
      repos: [{ id: 'repo-local', executionHostId: 'local' }],
      worktreesByRepo: {
        'repo-local': [{ id: 'wt-local', repoId: 'repo-local', executionHostId: 'local' }]
      }
    } as unknown as AppState
    expect(
      getClientCreationActionPolicy(localState, 'wt-local', incapableStatuses)['managed-browser']
    ).toEqual({
      state: 'enabled',
      provider: 'local-client'
    })
  })

  it('locks paired remote runtime links to Orca Browser with no System Browser escape on click or Cmd+Shift+Click', () => {
    const remoteDestinations = httpLinkActionDestinationsFor(
      { openLinksInApp: false },
      { kind: 'runtime', runtimeEnvironmentId: 'env-remote' },
      true,
      'https://example.com/docs',
      'wt-remote'
    )
    expect(remoteDestinations).toEqual({ primary: 'orca' })
    expect(httpLinkDirectClickDestination(remoteDestinations, false)).toBe('orca')
    expect(httpLinkDirectClickDestination(remoteDestinations, true)).toBe('orca')

    const localDestinations = httpLinkActionDestinationsFor(
      { openLinksInApp: false },
      { kind: 'local' },
      true,
      'https://example.com/docs',
      'wt-local'
    )
    expect(localDestinations).toEqual({ primary: 'system', alternate: 'orca' })
  })

  it('routes paired runtime links to the remote workspace browser even when forceSystemBrowser or modifierHeld is set', () => {
    const shellOpenSpy = vi.fn(async () => undefined)
    vi.stubGlobal('window', {
      api: {
        shell: { openUrl: shellOpenSpy }
      }
    })
    const openedRequests: unknown[] = []
    registerHttpLinkStoreAccessor(
      () =>
        ({
          settings: { openLinksInApp: false, openLinksInAppModifierInverts: true },
          createBrowserTab: () => undefined,
          setActiveWorktree: () => undefined
        }) satisfies HttpLinkStoreState
    )
    registerWorkspaceHttpLinkBrowserOpener(async (req) => {
      openedRequests.push(req)
      return null
    })

    const outcome = openOwnedHttpLink('https://anthropic.com/dashboard', {
      worktreeId: 'wt-remote',
      sourceOwner: { kind: 'runtime', runtimeEnvironmentId: 'env-remote' },
      forceSystemBrowser: true,
      modifierHeld: true
    })

    expect(outcome).toBe('orca-browser')
    expect(shellOpenSpy).not.toHaveBeenCalled()
    expect(openedRequests).toEqual([
      expect.objectContaining({
        workspaceId: 'wt-remote',
        url: 'https://anthropic.com/dashboard',
        expectedRuntimeEnvironmentId: 'env-remote'
      })
    ])
  })

  it('omits Open in default browser for remote streamed pages', () => {
    const resolveExternal = useServerPageOpenExternalResolver('env-remote', 'wt-remote')
    expect(resolveExternal('https://example.com')).toBeNull()
    expect(resolveExternal('http://localhost:3000')).toBeNull()
  })
})
