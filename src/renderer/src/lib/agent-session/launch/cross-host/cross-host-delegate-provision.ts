import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import type {
  CrossHostDelegateAgentId,
  CrossHostDelegatePrepareResult,
  CrossHostDelegateTaskInput,
  CrossHostDelegateTaskResult
} from '../../../../../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import { encodeBase64Bytes } from '@/lib/base64-bytes'
import { useAppStore } from '@/store/index'
import { buildRemoteDelegateLocalScriptSource } from './cross-host-delegate-remote-script'
import {
  applyFileDeltaViaStockRemoteRpc,
  callRemoteRuntime,
  type RemoteRpcCallFn
} from './cross-host-stock-file-sync'
import { resolvePairedLocalWorktreeForRemote } from './sync-cross-host-workspace-matching'
import { getCrossHostInlineSession } from './cross-host-inline-session-registry'

export { buildRemoteDelegateLocalScriptSource }

export const CROSS_HOST_DELEGATE_SCRIPT_REL_PATH = '.orca-cross-host/delegate-local.mjs'
export const CROSS_HOST_DELEGATE_CONFIG_REL_PATH = '.orca-cross-host/delegate-config.json'
const MAILBOX_REQUEST_REL_PATH = '.orca-cross-host/mailbox-request.json'

const provisionedSessionKeys = new Map<string, number>()
const activeMailboxWatchers = new Map<string, ReturnType<typeof setInterval>>()
const BRIDGE_PROVISION_TTL_MS = 60_000
const MAILBOX_POLL_INTERVAL_MS = 1_500

function utf8ToBase64(text: string): string {
  return encodeBase64Bytes(new TextEncoder().encode(text))
}

export function resetCrossHostDelegateProvisionStateForTests(): void {
  provisionedSessionKeys.clear()
  for (const timer of activeMailboxWatchers.values()) {
    clearInterval(timer)
  }
  activeMailboxWatchers.clear()
}

type MailboxRequestEnvelope = {
  requestId?: string
  payload?:
    | CrossHostDelegateTaskInput
    | {
        tasks?: CrossHostDelegateTaskInput[]
      }
}

async function pollRemoteMailboxOnce(args: {
  targetEnvironmentId: string
  remoteWorktreeSelector: string
  callRemote: RemoteRpcCallFn
}): Promise<void> {
  const reqRead = await args.callRemote<{ content?: string }>(
    args.targetEnvironmentId,
    'files.read',
    {
      worktree: args.remoteWorktreeSelector,
      relativePath: MAILBOX_REQUEST_REL_PATH
    }
  )
  if (!reqRead.ok || !reqRead.result?.content) {
    return
  }
  let parsed: MailboxRequestEnvelope
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fields are guarded below.
    parsed = JSON.parse(reqRead.result.content) as MailboxRequestEnvelope
  } catch {
    return
  }
  if (!parsed.requestId || !parsed.payload) {
    return
  }
  await args.callRemote(args.targetEnvironmentId, 'files.delete', {
    worktree: args.remoteWorktreeSelector,
    relativePath: MAILBOX_REQUEST_REL_PATH,
    expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID
  })

  const runSingle = async (task: CrossHostDelegateTaskInput) => {
    const res = await window.api.runtime.call({
      method: 'crossHostDelegate.ask',
      params: task
    })
    if (!res.ok) {
      throw new Error(res.error?.message ?? 'Local delegate task failed')
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostDelegate.ask returns CrossHostDelegateTaskResult.
    return res.result as CrossHostDelegateTaskResult
  }

  let replyBody: unknown
  try {
    if ('tasks' in parsed.payload && Array.isArray(parsed.payload.tasks)) {
      const results = await Promise.all(
        parsed.payload.tasks.map(async (task) => {
          try {
            return { ok: true as const, result: await runSingle(task) }
          } catch (error) {
            return {
              ok: false as const,
              agent: task.agent as CrossHostDelegateAgentId,
              model: task.model ?? null,
              error: error instanceof Error ? error.message : 'Delegate execution failed'
            }
          }
        })
      )
      replyBody = { ok: true, results }
    } else {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: non-batch payload matches CrossHostDelegateTaskInput.
      const single = await runSingle(parsed.payload as CrossHostDelegateTaskInput)
      replyBody = { ok: true, result: single }
    }
  } catch (error) {
    replyBody = {
      ok: false,
      error: error instanceof Error ? error.message : 'Delegate execution failed'
    }
  }

  await applyFileDeltaViaStockRemoteRpc({
    targetEnvironmentId: args.targetEnvironmentId,
    remoteWorktreeSelector: args.remoteWorktreeSelector,
    fileDelta: {
      deletes: [],
      writes: [
        {
          relativePath: `.orca-cross-host/mailbox-response-${parsed.requestId}.json`,
          contentBase64: utf8ToBase64(JSON.stringify(replyBody))
        }
      ]
    },
    callRemote: args.callRemote
  })
}

function ensureRemoteMailboxWatcher(args: {
  targetEnvironmentId: string
  remoteWorktreeSelector: string
  callRemote: RemoteRpcCallFn
}): void {
  const key = `${args.targetEnvironmentId}::${args.remoteWorktreeSelector}`
  if (activeMailboxWatchers.has(key)) {
    return
  }
  let busy = false
  const timer = setInterval(() => {
    if (busy) {
      return
    }
    busy = true
    void pollRemoteMailboxOnce(args).finally(() => {
      busy = false
    })
  }, MAILBOX_POLL_INTERVAL_MS)
  activeMailboxWatchers.set(key, timer)
}

export async function provisionCrossHostDelegateBridge(args: {
  targetEnvironmentId: string
  remoteWorktreeSelector: string
  localWorktreeId?: string | null
  callRemote?: RemoteRpcCallFn
  prepareLocal?: () => Promise<CrossHostDelegatePrepareResult | null>
  force?: boolean
}): Promise<CrossHostDelegatePrepareResult | null> {
  const callRemote = args.callRemote ?? callRemoteRuntime
  const cacheKey = `${args.targetEnvironmentId}::${args.remoteWorktreeSelector}`
  const priorAt = provisionedSessionKeys.get(cacheKey)
  if (!args.force && priorAt && Date.now() - priorAt < BRIDGE_PROVISION_TTL_MS) {
    return null
  }

  let prepared: CrossHostDelegatePrepareResult | null = null
  if (args.prepareLocal) {
    prepared = await args.prepareLocal()
  } else {
    const prepareCall = await window.api?.runtime?.call({
      method: 'crossHostDelegate.prepare',
      params: args.localWorktreeId ? { worktree: `id:${args.localWorktreeId}` } : {}
    })
    if (prepareCall?.ok) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: crossHostDelegate.prepare returns CrossHostDelegatePrepareResult.
      prepared = prepareCall.result as CrossHostDelegatePrepareResult
    }
  }
  if (!prepared) {
    return null
  }

  if (prepared.orcaWsEndpoints.length > 0) {
    await callRemote(args.targetEnvironmentId, 'crossHostPairing.syncClientEndpoint', {
      ...(prepared.runtimeId ? { clientRuntimeId: prepared.runtimeId } : {}),
      clientMachineName: prepared.machineName,
      wsEndpoints: prepared.orcaWsEndpoints
    }).catch(() => undefined)
  }

  const configContent = `${JSON.stringify(
    {
      version: 1,
      machineName: prepared.machineName,
      runtimeId: prepared.runtimeId,
      localWorktreePath: prepared.localWorktreePath,
      orcaWsEndpoints: prepared.orcaWsEndpoints,
      delegateEndpoints: prepared.delegateEndpoints,
      delegateToken: prepared.delegateToken,
      agents: prepared.agents
    },
    null,
    2
  )}\n`

  // Use files.delete + files.writeBase64 so stock remote runtimes mkdir(.orca-cross-host) recursively.
  await applyFileDeltaViaStockRemoteRpc({
    targetEnvironmentId: args.targetEnvironmentId,
    remoteWorktreeSelector: args.remoteWorktreeSelector,
    fileDelta: {
      deletes: [],
      writes: [
        {
          relativePath: CROSS_HOST_DELEGATE_CONFIG_REL_PATH,
          contentBase64: utf8ToBase64(configContent)
        },
        {
          relativePath: CROSS_HOST_DELEGATE_SCRIPT_REL_PATH,
          contentBase64: utf8ToBase64(buildRemoteDelegateLocalScriptSource())
        }
      ]
    },
    callRemote
  })

  provisionedSessionKeys.set(cacheKey, Date.now())
  ensureRemoteMailboxWatcher({
    targetEnvironmentId: args.targetEnvironmentId,
    remoteWorktreeSelector: args.remoteWorktreeSelector,
    callRemote
  })
  return prepared
}

export async function ensureLocalDelegateBridgeForSend(localWorktreeId: string): Promise<void> {
  const callLocalAsRemote: RemoteRpcCallFn = async <T>(
    _environmentId: string,
    method: Parameters<RemoteRpcCallFn>[1],
    params?: unknown
  ) => {
    const response = await window.api?.runtime?.call({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: local runtime supports files.delete and files.writeBase64.
      method: method as Parameters<typeof window.api.runtime.call>[0]['method'],
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: params match files.delete / files.writeBase64 contract.
      params: params as never
    })
    if (!response?.ok) {
      return {
        ok: false as const,
        code: response?.error?.code,
        message: response?.error?.message ?? `Local RPC ${method} failed`
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: caller guards result fields.
    return { ok: true as const, result: response.result as T }
  }
  await provisionCrossHostDelegateBridge({
    targetEnvironmentId: LOCAL_EXECUTION_HOST_ID,
    remoteWorktreeSelector: `id:${localWorktreeId}`,
    localWorktreeId,
    callRemote: callLocalAsRemote
  }).catch(() => undefined)
}

export async function ensureCrossHostDelegateBridgeForSend(args: {
  targetEnvironmentId: string
  remoteWorktreeId: string
  sessionId?: string | null
}): Promise<void> {
  const inlineBinding = getCrossHostInlineSession(args.sessionId)
  if (inlineBinding && inlineBinding.remoteEnvironmentId === args.targetEnvironmentId) {
    await provisionCrossHostDelegateBridge({
      targetEnvironmentId: args.targetEnvironmentId,
      remoteWorktreeSelector: `id:${inlineBinding.remoteWorktreeId}`,
      localWorktreeId: inlineBinding.localWorktreeId
    }).catch(() => undefined)
    return
  }
  const state = useAppStore.getState()
  const pairedLocal = resolvePairedLocalWorktreeForRemote(
    state,
    args.targetEnvironmentId,
    args.remoteWorktreeId
  )
  await provisionCrossHostDelegateBridge({
    targetEnvironmentId: args.targetEnvironmentId,
    remoteWorktreeSelector: `id:${args.remoteWorktreeId}`,
    localWorktreeId: pairedLocal?.localWorktreeId ?? null
  }).catch(() => undefined)
}
