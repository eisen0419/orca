import { afterEach, expect, it, vi } from 'vitest'
import type { AgentSessionSubscribeEvent } from '../../../../shared/agent-session/agent-session-wire'
import { createStructuredAgentSessionEventCoalescer } from '../../../../shared/agent-session/view/live-read/structured-agent-session-coalescer'
import { BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES } from '../../../../shared/browser/client-hosting/browser-client-hosting-eligibility'
import { BROWSER_SCREENCAST_RUNTIME_CAPABILITY } from '../../../../shared/browser/runtime/browser-runtime-capabilities'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import {
  agentReferenceToken,
  isPublicOrchestrationAddress,
  parseOrchestrationSpawnTargetAddress
} from '../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import { getProjectIdentityKey } from '../../../../shared/project/host-setup/project-host-setup-projection'
import {
  environment,
  status
} from '@/components/sidebar/worktree-list/listing/host-status-test-fixtures'
import {
  makeRepo,
  makeWorktree
} from '@/components/worktree-jump/worktree-jump-palette-test-fixtures'
import { openWorkspaceBrowserTab } from '@/lib/browser/workspace/workspace-browser-tab-open'
import {
  getClientCreationActionPolicy,
  runtimeHostsPagesOnThisDesktop
} from '@/lib/workspace/creation/surface-policy/client-creation-action-policy'
import {
  ensureBrowserClientHostOnRuntimeContact,
  ensureBrowserClientHostsForRestoredPages
} from '@/runtime/browser/client-hosting/restored-client-hosted-browser-host-attach'
import * as runtimeBrowser from '@/runtime/browser/creation/web-runtime-browser-creation'
import { useAppStore } from '@/store/index'
import type { RemoteBrowserPageHandle } from '@/store/slices/browser/browser-slice-contract'
import { serializeNativeChatAgentReferences } from './composer/pickers/native-chat-agent-reference-send'
import { buildCrossHostComposerAgentMentions } from './cross-host-composer-mentions'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([
  ['ssh://git@github.com:22/Eisen0419/Orca.git', ''],
  ['https://github.com/eisen0419/orca.git', ''],
  ['git@github.com:eisen0419/orca.git', ''],
  ['', 'GITHUB.COM/eisen0419/orca/']
])('resolves remote URL %j and projected key %j to the same project', (remoteUrl, canonicalKey) => {
  const gitRemoteIdentity = { remoteName: remoteUrl ? 'origin' : '', remoteUrl, canonicalKey }
  expect(getProjectIdentityKey({ id: 'clone', gitRemoteIdentity })).toBe('github:eisen0419/orca')
})

type Batch = Extract<AgentSessionSubscribeEvent, { type: 'batch' }>

function toolBatch(sequence: number, state: 'running' | 'completed', itemId = 'call'): Batch {
  return {
    type: 'batch',
    sessionId: 'session',
    batch: {
      cursor: { epoch: 'epoch', sequence },
      items: [
        {
          itemId,
          revision: sequence,
          sequence: itemId === 'call' ? 1 : 2,
          observedAt: sequence,
          body: { kind: 'tool-call', name: 'build', input: {}, state }
        }
      ],
      submissions: [],
      removedItemIds: []
    }
  }
}

it('publishes one batch with the latest running revision of each tool call after 50 ms', () => {
  vi.useFakeTimers()
  const emit = vi.fn<(event: AgentSessionSubscribeEvent) => void>()
  const coalescer = createStructuredAgentSessionEventCoalescer(emit, { ms: 50 })
  coalescer.push(toolBatch(1, 'running'))
  vi.advanceTimersByTime(20)
  const other = toolBatch(2, 'running', 'other')
  coalescer.push(other)
  vi.advanceTimersByTime(29)
  const latest = toolBatch(3, 'running')
  coalescer.push(latest)
  expect(emit).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(emit.mock.calls).toEqual([
    [
      {
        ...latest,
        batch: { ...latest.batch, items: [...latest.batch.items, ...other.batch.items] }
      }
    ]
  ])
})

it('flushes held output before completion in the same tick and never replays the running row', () => {
  vi.useFakeTimers()
  const events: AgentSessionSubscribeEvent[] = []
  const coalescer = createStructuredAgentSessionEventCoalescer((event) => events.push(event))
  const running = toolBatch(1, 'running')
  const completed = toolBatch(2, 'completed')
  coalescer.push(running)
  expect(events).toEqual([])
  coalescer.push(completed)
  expect(events).toEqual([running, completed])
  vi.advanceTimersByTime(50)
  expect(events).toEqual([running, completed])
})

it.each([true, false])(
  'keeps remote page ownership on the server with streaming=%s',
  async (stream) => {
    vi.stubGlobal('__ORCA_WEB_CLIENT__', false)
    const runtime = environment('peer')
    const repo = { ...makeRepo(), executionHostId: 'runtime:peer' as const }
    const tree = makeWorktree(`${repo.id}::/work`, 'Work', {
      hostId: repo.executionHostId,
      runtimeOwnerEnvironmentId: runtime.id,
      path: '/work'
    })
    const capabilities = [
      ...BROWSER_CLIENT_HOSTING_RUNTIME_CAPABILITIES,
      ...(stream ? [BROWSER_SCREENCAST_RUNTIME_CAPABILITY] : [])
    ]
    const statuses = new Map([
      [runtime.id, { status: { ...status(runtime.id), capabilities }, checkedAt: 1 }]
    ])
    const state = {
      ...useAppStore.getInitialState(),
      repos: [repo],
      worktreesByRepo: { [repo.id]: [tree] },
      runtimeEnvironments: [runtime],
      runtimeStatusByEnvironmentId: statuses,
      settings: { ...getDefaultSettings('/fixture'), browserClientHostedRemoteEnabled: true }
    }
    vi.spyOn(useAppStore, 'getState').mockReturnValue(state)
    const local = vi.spyOn(state, 'createBrowserTab').mockImplementation(() => {
      throw new Error('Remote page routed to desktop')
    })
    const server = vi
      .spyOn(runtimeBrowser, 'createWebRuntimeSessionBrowserTab')
      .mockResolvedValue(true)
    expect(runtimeHostsPagesOnThisDesktop(state, runtime.id, statuses, 'client')).toBe(false)
    const availability = getClientCreationActionPolicy(state, tree.id, statuses)['managed-browser']
    expect(availability).toMatchObject(
      stream ? { state: 'enabled', provider: 'paired-runtime' } : { state: 'hidden' }
    )
    const opened = openWorkspaceBrowserTab({
      workspaceId: tree.id,
      url: 'https://example.invalid/',
      intent: { kind: 'url' },
      browseFromThisDevice: true
    })
    if (stream) {
      await expect(opened).resolves.toBeNull()
      expect(server).toHaveBeenCalledWith(expect.objectContaining({ environmentId: runtime.id }))
    } else {
      await expect(opened).rejects.toMatchObject({
        display: { stage: 'route', code: 'browser_unavailable' }
      })
      expect(server).not.toHaveBeenCalled()
    }
    expect(local).not.toHaveBeenCalled()
  }
)

it('does not reacquire a desktop lease for a previously client-hosted page on restore or reconnect', async () => {
  const prepare = vi.fn(async () => ({ kind: 'server' as const }))
  vi.stubGlobal('window', {
    api: { runtimeEnvironments: { prepareBrowserClientHostPlacement: prepare } }
  })
  const handle: RemoteBrowserPageHandle = {
    environmentId: 'peer',
    remotePageId: 'page',
    restoredClientHosted: true,
    placedHere: true,
    placement: {
      kind: 'client',
      browserHostClientId: 'desktop',
      browserHostGeneration: 1,
      pageHostGeneration: 1
    }
  }
  const state = { remoteBrowserPageHandlesByPageId: { page: handle } }
  await ensureBrowserClientHostsForRestoredPages(state)
  await ensureBrowserClientHostOnRuntimeContact(state, 'peer')
  expect(prepare).not.toHaveBeenCalled()
})

it.each([
  [' Build Node / CI! ', 'Build-Node-CI'],
  ['???', 'peer-id']
])('serializes mentions for %j using a single host selector', (name, selector) => {
  const remote = buildCrossHostComposerAgentMentions([{ id: 'peer-id', name }]).filter(
    ({ reference }) => reference.hostKey === 'runtime:peer-id'
  )
  expect(remote.map(({ reference }) => reference.agentType).sort()).toEqual(['claude', 'codex'])
  for (const { reference } of remote) {
    const agent = reference.agentType
    expect(reference.address).toBe(`spawn:${agent}@${selector}`)
    expect(isPublicOrchestrationAddress(reference.address)).toBe(true)
    expect(parseOrchestrationSpawnTargetAddress(reference.address)).toEqual({
      agent,
      hostSelector: selector
    })
    const document = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'nativeChatAgentReference', attrs: reference }]
        }
      ]
    }
    const sent = serializeNativeChatAgentReferences(agentReferenceToken(reference), document)
    expect(sent).toContain(
      `orca orchestration worker-start --agent ${agent} --on ${selector} --task '<task-id>'`
    )
  }
})
