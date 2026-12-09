import { afterEach, describe, expect, it } from 'vitest'
import { RPC_PARAMS_BY_METHOD } from '../../../../../../shared/rpc-contract/rpc-params-catalog.generated'
import {
  CROSS_HOST_DELEGATE_CONFIG_REL_PATH,
  CROSS_HOST_DELEGATE_SCRIPT_REL_PATH,
  provisionCrossHostDelegateBridge,
  resetCrossHostDelegateProvisionStateForTests
} from './cross-host-delegate-provision'
import type { RemoteRpcCallFn } from './cross-host-stock-file-sync'

describe('provisionCrossHostDelegateBridge stock remote runtime compatibility', () => {
  afterEach(() => {
    resetCrossHostDelegateProvisionStateForTests()
  })

  it('writes .orca-cross-host bridge files via mkdir-creating files.writeBase64 RPCs with expectedExecutionHostId=local', async () => {
    const calls: { method: string; params: unknown }[] = []
    const callRemote: RemoteRpcCallFn = async <T>(_envId, method, params) => {
      calls.push({ method, params })
      if (method === 'crossHostPairing.syncClientEndpoint') {
        return { ok: false, code: 'method_not_found', message: 'Method not found' }
      }
      expect(Object.hasOwn(RPC_PARAMS_BY_METHOD, method)).toBe(true)
      const schema = RPC_PARAMS_BY_METHOD[method as keyof typeof RPC_PARAMS_BY_METHOD]
      if (schema) {
        expect(() => schema.parse(params ?? {})).not.toThrow()
      }
      // Stock files.write fails on missing .orca-cross-host subdirectory; verify it is never called.
      expect(method).not.toBe('files.write')
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub returns generic ok result.
      return { ok: true, result: { ok: true } as unknown as T }
    }

    const result = await provisionCrossHostDelegateBridge({
      targetEnvironmentId: '67a6278d-f4aa-460c-8c22-dd44f175ad89',
      remoteWorktreeSelector: 'id:wt-1',
      callRemote,
      force: true,
      prepareLocal: async () => ({
        machineName: 'EisenMacProBot',
        runtimeId: 'rt-1',
        localWorktreePath: '/Users/eisen/orca/workspaces/test/goldeye',
        orcaWsPort: 6770,
        orcaWsEndpoints: ['ws://100.85.105.99:6770'],
        delegateEndpoints: ['http://100.85.105.99:54321'],
        delegateToken: 'tok-secret',
        agents: [
          {
            agent: 'codex',
            label: 'Codex',
            models: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', isDefault: true }]
          }
        ]
      })
    })

    expect(result?.machineName).toBe('EisenMacProBot')
    expect(calls.map((c) => c.method)).toEqual([
      'crossHostPairing.syncClientEndpoint',
      'files.delete',
      'files.writeBase64',
      'files.delete',
      'files.writeBase64'
    ])
    expect(calls[2]?.params).toMatchObject({
      worktree: 'id:wt-1',
      relativePath: CROSS_HOST_DELEGATE_CONFIG_REL_PATH,
      expectedExecutionHostId: 'local'
    })
    expect(calls[4]?.params).toMatchObject({
      worktree: 'id:wt-1',
      relativePath: CROSS_HOST_DELEGATE_SCRIPT_REL_PATH,
      expectedExecutionHostId: 'local'
    })
  })
})
