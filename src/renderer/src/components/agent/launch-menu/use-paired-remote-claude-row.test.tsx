// @vitest-environment happy-dom
import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, useStore } from 'zustand'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { RPC_PARAMS_BY_METHOD } from '../../../../../shared/rpc-contract/rpc-params-catalog.generated'
import type { AgentPickerEntry } from '../../../../../shared/agent-launch/picker/agent-launch-picker'
import type { NewTabAgentMenuRow } from '../../../../../shared/agent-launch/picker/agent-launch-picker-rows'

const mockEnvironmentsState = {
  runtimeEnvironments: [
    {
      id: '67a6278d-f4aa-460c-8c22-dd44f175ad89',
      name: 'us-macmini',
      createdAt: 100,
      pairingRevision: 1
    }
  ],
  removedRuntimeEnvironmentIds: new Set<string>()
}

const testAppStore = createStore(() => mockEnvironmentsState)
const mockReadModelMenuCatalog = vi.fn()
const mockReadCliCatalog = vi.fn()
const mockSubscribeStatusChanges = vi.fn(() => () => {})

vi.mock('@/store/index', () => ({
  useAppStore: <T,>(selector: (state: typeof mockEnvironmentsState) => T) =>
    useStore(testAppStore, selector)
}))

vi.mock('@/store/slices/runtime-status/views/runtime-status-subscriptions', () => ({
  runtimeStatusSubscriptionsFor: () => ({
    subscribeStatusChanges: mockSubscribeStatusChanges
  })
}))

vi.mock('@/store/retained-views/app-state-view', () => ({
  useAppStateValue: <T,>(selector: (state: typeof mockEnvironmentsState) => T) =>
    useStore(testAppStore, selector)
}))

vi.mock('@/runtime/native-chat/model-catalogs/model-menu-catalog-read', () => ({
  readModelMenuCatalog: (...args: unknown[]) => mockReadModelMenuCatalog(...args)
}))

vi.mock('../agent-launch-picker-cli-model-catalog', () => ({
  agentPickerListsCliModels: () => true,
  readAgentPickerCliModelCatalog: (...args: unknown[]) => mockReadCliCatalog(...args)
}))

import {
  decorateCrossHostPickerEntry,
  pickPreferredPairedClaudeEnvironment,
  resetPairedRemoteClaudeProbeCacheForTests,
  resolveCrossHostRowEnvironmentName,
  usePairedRemoteClaudePrewarm,
  useRowsWithPairedRemoteClaude
} from './use-paired-remote-claude-row'
import { agentPickerModelCatalogReads } from '../agent-launch-picker-host-reads'

describe('use-paired-remote-claude-row & cross-host catalog routing', () => {
  const runtimeCall = vi.fn()

  beforeEach(() => {
    resetPairedRemoteClaudeProbeCacheForTests()
    runtimeCall.mockReset()
    mockReadModelMenuCatalog.mockReset()
    mockReadCliCatalog.mockReset()
    mockSubscribeStatusChanges.mockClear()
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        runtimeEnvironments: {
          call: runtimeCall
        }
      }
    })
  })

  it('calls real preflight.installedAgents RPC with string[] reply and prepends remote Claude row', async () => {
    runtimeCall.mockResolvedValue({
      ok: true,
      result: {
        agents: ['claude', 'codex'],
        settings: {
          disabledTuiAgents: [],
          defaultTuiAgent: 'claude'
        }
      }
    })

    const baseRows: NewTabAgentMenuRow[] = [
      { kind: 'terminal', agent: 'codex', executionHostId: LOCAL_EXECUTION_HOST_ID },
      { kind: 'chat', agent: 'antigravity', executionHostId: LOCAL_EXECUTION_HOST_ID }
    ]

    const { result } = renderHook(() => useRowsWithPairedRemoteClaude(baseRows, true))

    await waitFor(() => {
      expect(result.current[0]).toEqual({
        kind: 'chat',
        agent: 'claude',
        executionHostId: 'runtime:67a6278d-f4aa-460c-8c22-dd44f175ad89'
      })
    })
    expect(result.current.map((row) => row.agent)).toEqual(['claude', 'codex', 'antigravity'])

    const callArg = runtimeCall.mock.calls[0]?.[0] as {
      selector: string
      method: string
      params?: unknown
      wake?: boolean
    }
    expect(callArg.method).toBe('preflight.installedAgents')
    expect(callArg.wake).toBe(true)
    expect(Object.hasOwn(RPC_PARAMS_BY_METHOD, callArg.method)).toBe(true)
    const schema = RPC_PARAMS_BY_METHOD['preflight.installedAgents']
    expect(() => schema.parse(callArg.params ?? {})).not.toThrow()
  })

  it('omits remote Claude row when claude is disabled in remote host settings', async () => {
    runtimeCall.mockResolvedValue({
      ok: true,
      result: {
        agents: ['claude', 'codex'],
        settings: {
          disabledTuiAgents: ['claude']
        }
      }
    })

    const baseRows: NewTabAgentMenuRow[] = [
      { kind: 'terminal', agent: 'codex', executionHostId: LOCAL_EXECUTION_HOST_ID }
    ]

    const { result } = renderHook(() => useRowsWithPairedRemoteClaude(baseRows, true))
    await waitFor(() => {
      expect(runtimeCall).toHaveBeenCalledTimes(1)
    })
    expect(result.current.map((row) => row.agent)).toEqual(['codex'])
  })

  it('prewarms at app startup so opening the + menu renders Claude · us-macmini on frame 1', async () => {
    runtimeCall.mockResolvedValue({
      ok: true,
      result: {
        agents: ['claude', 'codex'],
        settings: { disabledTuiAgents: [] }
      }
    })

    renderHook(() => usePairedRemoteClaudePrewarm())
    await waitFor(() => {
      expect(runtimeCall).toHaveBeenCalledTimes(1)
    })

    const baseRows: NewTabAgentMenuRow[] = [
      { kind: 'terminal', agent: 'codex', executionHostId: LOCAL_EXECUTION_HOST_ID }
    ]
    const { result } = renderHook(() => useRowsWithPairedRemoteClaude(baseRows, true))
    expect(result.current[0]).toEqual({
      kind: 'chat',
      agent: 'claude',
      executionHostId: 'runtime:67a6278d-f4aa-460c-8c22-dd44f175ad89'
    })
    expect(runtimeCall).toHaveBeenCalledTimes(1)
  })

  it('ranks dedicated macmini / alwaysOn environments ahead of generic paired hosts', () => {
    const picked = pickPreferredPairedClaudeEnvironment(
      [
        { id: 'env-1', name: 'build-box' },
        { id: 'env-2', name: 'us-macmini' }
      ],
      new Set()
    )
    expect(picked?.id).toBe('env-2')
  })

  it('decorates cross-host picker entry as Claude · us-macmini with chat surface and search aliases', () => {
    const rawEntry: AgentPickerEntry = {
      agent: 'claude',
      label: 'Claude',
      aliases: ['claude'],
      surfaces: ['terminal', 'chat'],
      defaultSurface: 'terminal',
      terminal: {},
      structured: {},
      catalog: { origin: 'unknown' },
      coherentCatalog: false,
      rows: [
        {
          kind: 'chat',
          agent: 'claude',
          executionHostId: 'runtime:67a6278d-f4aa-460c-8c22-dd44f175ad89'
        }
      ]
    }

    const environments = [{ id: '67a6278d-f4aa-460c-8c22-dd44f175ad89', name: 'us-macmini' }]
    expect(
      resolveCrossHostRowEnvironmentName(
        LOCAL_EXECUTION_HOST_ID,
        rawEntry.rows[0]?.executionHostId,
        environments
      )
    ).toBe('us-macmini')

    const decorated = decorateCrossHostPickerEntry(
      rawEntry,
      LOCAL_EXECUTION_HOST_ID,
      environments,
      (item) => item
    )
    expect(decorated.label).toBe('Claude · us-macmini')
    expect(decorated.defaultSurface).toBe('chat')
    expect(decorated.surfaces).toEqual(['chat'])
    expect(decorated.aliases).toContain('us-macmini')
  })

  it('routes cross-host Claude model catalog reads to us-macmini instead of local CLI discovery', async () => {
    mockReadModelMenuCatalog.mockResolvedValue({
      models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6' }]
    })

    const reads = agentPickerModelCatalogReads({
      target: { kind: 'local' },
      worktree: '/Users/eisen/orca/workspaces/test/goldeye'
    })

    const crossHostClaudeEntry: AgentPickerEntry = {
      agent: 'claude',
      label: 'Claude · us-macmini',
      aliases: ['claude', 'us-macmini'],
      surfaces: ['chat'],
      defaultSurface: 'chat',
      terminal: {},
      structured: {},
      catalog: { origin: 'unknown' },
      coherentCatalog: true,
      rows: [
        {
          kind: 'chat',
          agent: 'claude',
          executionHostId: 'runtime:67a6278d-f4aa-460c-8c22-dd44f175ad89'
        }
      ]
    }

    const controller = new AbortController()
    await reads.catalog(crossHostClaudeEntry, true, controller.signal, false)

    expect(mockReadCliCatalog).not.toHaveBeenCalled()
    expect(mockReadModelMenuCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'claude',
        worktree: undefined,
        target: {
          kind: 'environment',
          environmentId: '67a6278d-f4aa-460c-8c22-dd44f175ad89'
        }
      }),
      true,
      controller.signal
    )
  })
})
