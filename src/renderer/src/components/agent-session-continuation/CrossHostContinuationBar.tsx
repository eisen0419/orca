import { useState } from 'react'
import { ArrowLeftRight, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import {
  buildAgentSessionContinuationPrompt,
  type AgentSessionContinuationContextMode,
  type AgentSessionContinuationRequest
} from '../../../../shared/agent-session/conversation-context/agent-session-continuation'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import type { TuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent'
import { isTuiAgentEnabled } from '../../../../shared/agent-launch/catalog/tui-agent-selection'
import { launchCrossHostCoordinatorFromLocalWorkspace } from '@/lib/agent-session/launch/cross-host/launch-cross-host-coordinator'
import { pickPreferredPairedClaudeEnvironment } from '@/components/agent/launch-menu/use-paired-remote-claude-row'
import {
  resolvePairedLocalWorktreeForRemote,
  syncRemoteWorkspaceToLocal
} from '@/lib/agent-session/launch/cross-host/sync-cross-host-workspace'
import { launchAgentInNewTabWithOutcome } from '@/lib/agent-session/launch/new-tab/launch-agent-in-new-tab'
import { runtimeEnvironmentIdOrLocalUnlessTwin } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { useAppStore } from '@/store'

export function CrossHostContinuationBar({
  request,
  contextMode,
  disabled,
  onCompleted
}: {
  request: AgentSessionContinuationRequest | null
  contextMode: AgentSessionContinuationContextMode
  disabled: boolean
  onCompleted: () => void
}): React.JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const runtimeEnvironments = useAppStore((state) => state.runtimeEnvironments)
  const removedIds = useAppStore((state) => state.removedRuntimeEnvironmentIds)
  const settings = useAppStore((state) => state.settings)

  if (!request) {
    return null
  }
  const state = useAppStore.getState()
  const sourceRuntimeId = runtimeEnvironmentIdOrLocalUnlessTwin(state, request.worktreeId)

  if (sourceRuntimeId) {
    const pairedLocal = resolvePairedLocalWorktreeForRemote(
      state,
      sourceRuntimeId,
      request.worktreeId
    )
    if (!pairedLocal) {
      return null
    }
    const disabledAgents = settings?.disabledTuiAgents ?? []
    const preferredLocalAgent: TuiAgent = isTuiAgentEnabled('codex', disabledAgents)
      ? 'codex'
      : isTuiAgentEnabled('antigravity', disabledAgents)
        ? 'antigravity'
        : 'opencode'

    return (
      <div className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/40 px-2.5 py-2">
        <div className="min-w-0 text-xs text-muted-foreground">
          Sync uncommitted changes back and continue on this device
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 cursor-pointer"
          disabled={disabled || busy}
          onClick={() => {
            const prompt = buildAgentSessionContinuationPrompt(request.source, contextMode)
            if (!prompt || busy) {
              return
            }
            setBusy(true)
            void syncRemoteWorkspaceToLocal({
              remoteEnvironmentId: sourceRuntimeId,
              remoteWorktreeId: request.worktreeId,
              localWorktreeId: pairedLocal.localWorktreeId,
              revealLocal: true
            })
              .then(() => {
                launchAgentInNewTabWithOutcome({
                  requestId: createNonSecureContextUuid(),
                  agent: preferredLocalAgent,
                  requestedSurface: 'chat',
                  selectedExecutionHostId: LOCAL_EXECUTION_HOST_ID,
                  worktreeId: pairedLocal.localWorktreeId,
                  prompt,
                  promptDelivery: 'auto-submit',
                  launchSource: request.launchSource
                })
                onCompleted()
              })
              .catch(() => {})
              .finally(() => setBusy(false))
          }}
        >
          {busy ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <ArrowLeftRight className="size-3.5" />
          )}
          Continue locally ({preferredLocalAgent})
        </Button>
      </div>
    )
  }

  const activeRemote = pickPreferredPairedClaudeEnvironment(runtimeEnvironments, removedIds)
  if (!activeRemote) {
    return null
  }
  const remoteHostId = toRuntimeExecutionHostId(activeRemote.id)

  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/40 px-2.5 py-2">
      <div className="min-w-0 text-xs text-muted-foreground">
        Sync workspace snapshot and continue on {activeRemote.name}
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0 cursor-pointer"
        disabled={disabled || busy}
        onClick={() => {
          const prompt = buildAgentSessionContinuationPrompt(request.source, contextMode)
          if (!prompt || busy) {
            return
          }
          setBusy(true)
          void launchCrossHostCoordinatorFromLocalWorkspace({
            localWorktreeId: request.worktreeId,
            targetEnvironmentId: activeRemote.id,
            targetEnvironmentName: activeRemote.name,
            remoteExecutionHostId: remoteHostId,
            row: {
              kind: 'chat',
              agent: 'claude',
              executionHostId: remoteHostId
            },
            prompt,
            promptDelivery: 'auto-submit',
            launchSource: request.launchSource
          })
            .then(() => onCompleted())
            .finally(() => setBusy(false))
        }}
      >
        {busy ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <ArrowLeftRight className="size-3.5" />
        )}
        Continue on {activeRemote.name} (Claude)
      </Button>
    </div>
  )
}
