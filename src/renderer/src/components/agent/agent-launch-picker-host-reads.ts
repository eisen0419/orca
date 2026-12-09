import type { AgentSessionModelCatalogResult } from '../../../../shared/agent-session/agent-session-wire'
import type { RuntimeGitContext } from '@/runtime/source-control/git/runtime-git-client-context'
import {
  agentPickerListsCliModels,
  readAgentPickerCliModelCatalog
} from './agent-launch-picker-cli-model-catalog'
import { structuredAgentSessionHostSupports } from '@/runtime/native-chat/host-capabilities/structured-agent-session-host-support'
import { AGENT_SESSION_MODEL_CATALOG_RELIST_RUNTIME_CAPABILITY } from '../../../../shared/agent-session/capabilities/structured-agent-session-surface-capabilities'
import { callStructuredAgentSession } from '@/runtime/native-chat/requests/structured-agent-session-call'
import {
  readModelMenuCatalog,
  type ModelMenuReadScope
} from '@/runtime/native-chat/model-catalogs/model-menu-catalog-read'
import { subscribeModelMenuInvalidation } from '@/runtime/native-chat/model-catalogs/model-menu-invalidation'
import { parseStructuredLaunchSeedOptions } from '../../../../shared/native-chat/input/session-options/native-chat-session-option-defaults'
import { isAgentChatPermissionChoice } from '../../../../shared/agent-launch/permissions/agent-chat-permission-mode'
import type { AgentPickerEntry } from '../../../../shared/agent-launch/picker/agent-launch-picker'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { structuredAgentSessionTargetForHost } from '@/runtime/native-chat/session-ownership/structured-agent-session-owner'

function sameRuntimeTarget(
  left: RuntimeClientTarget | null,
  right: RuntimeClientTarget | null
): boolean {
  if (left === right) {
    return true
  }
  if (!left || !right || left.kind !== right.kind) {
    return false
  }
  return left.kind === 'local' || (right.kind === 'environment' && left.environmentId === right.environmentId)
}

export function agentPickerModelCatalogReads(
  input: Omit<ModelMenuReadScope, 'agent' | 'target'> & {
    target: RuntimeClientTarget | null
    cliDiscoveryRuntime?: RuntimeGitContext | null
  }
) {
  const { target, cliDiscoveryRuntime } = input
  return {
    catalog: async (
      entry: AgentPickerEntry,
      waitForListing: boolean,
      signal: AbortSignal,
      relist = false
    ) => {
      const rowHostId = entry.rows[0]?.executionHostId
      const entryTarget = rowHostId ? structuredAgentSessionTargetForHost(rowHostId) : target
      const crossHostEntry = !sameRuntimeTarget(entryTarget, target)
      const effectiveTarget = crossHostEntry ? entryTarget : target
      const effectiveWorktree = crossHostEntry ? undefined : input.worktree
      return !crossHostEntry && cliDiscoveryRuntime && agentPickerListsCliModels(entry)
        ? readAgentPickerCliModelCatalog(entry.agent, cliDiscoveryRuntime)
        : !effectiveTarget
          ? undefined
          : entry.agent === 'antigravity'
            ? callStructuredAgentSession<AgentSessionModelCatalogResult>(
                effectiveTarget,
                'agentSession.modelCatalog',
                {
                  ...(effectiveWorktree ? { worktree: effectiveWorktree } : {}),
                  agent: entry.agent,
                  ...(waitForListing ? { waitForListing } : {}),
                  // The catalog this read answers from, on its host, lists again.
                  ...(relist &&
                  (await structuredAgentSessionHostSupports(
                    effectiveTarget,
                    AGENT_SESSION_MODEL_CATALOG_RELIST_RUNTIME_CAPABILITY
                  ))
                    ? { relist: true }
                    : {})
                }
              )
            : readModelMenuCatalog(
                { ...input, worktree: effectiveWorktree, target: effectiveTarget, agent: entry.agent },
                waitForListing,
                signal
              )
    },
    refreshOnInvalidation: (entry: Pick<AgentPickerEntry, 'agent'>) =>
      !!target &&
      !(cliDiscoveryRuntime && agentPickerListsCliModels(entry)) &&
      entry.agent !== 'antigravity',
    subscribeInvalidation: target
      ? (listener: () => void) => subscribeModelMenuInvalidation(target, listener)
      : undefined
  }
}

export async function readAgentPickerLaunchSupport(
  target: RuntimeClientTarget | null,
  selector: string | undefined,
  agent: AgentPickerEntry['agent']
): Promise<AgentPickerEntry['structured'] | undefined> {
  if (!selector || !target) {
    return undefined
  }
  const support = await callStructuredAgentSession<{ seedOptions?: Record<string, string> }>(
    target,
    'agentSession.createSupport',
    { worktree: selector, agent }
  )
  const parsed = parseStructuredLaunchSeedOptions(support?.seedOptions)
  if (!parsed) {
    return undefined
  }
  const { model, permissionMode, ...options } = parsed
  return {
    ...(model ? { model } : {}),
    options,
    ...(isAgentChatPermissionChoice(permissionMode) ? { permissionMode } : {})
  }
}
