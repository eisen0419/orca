import { useState } from 'react'
import { ArrowDownToLine, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { useAppStore } from '@/store'
import { syncRemoteWorkspaceToLocal } from '@/lib/agent-session/launch/cross-host/sync-cross-host-workspace'

export function NativeChatCrossHostSyncButton({
  worktreeId,
  tabHostId,
  focused
}: {
  worktreeId: string
  tabHostId: ExecutionHostId | undefined
  focused: boolean
}): React.JSX.Element | null {
  const [syncing, setSyncing] = useState(false)
  const parsed = parseExecutionHostId(tabHostId)
  const remoteEnvironmentId = parsed?.kind === 'runtime' ? parsed.environmentId : null
  const hostName = useAppStore(
    (state) => state.runtimeEnvironments.find((env) => env.id === remoteEnvironmentId)?.name
  )

  if (!focused || !remoteEnvironmentId) {
    return null
  }

  const label = hostName
    ? `Pull changes from ${hostName} to local workspace`
    : 'Pull remote changes to local workspace'

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="pane-title"
          size="icon-xs"
          aria-label={label}
          disabled={syncing}
          onClick={(event) => {
            event.stopPropagation()
            if (syncing) {
              return
            }
            setSyncing(true)
            void syncRemoteWorkspaceToLocal({
              remoteEnvironmentId,
              remoteEnvironmentName: hostName,
              remoteWorktreeId: worktreeId
            })
              .catch(() => undefined)
              .finally(() => {
                setSyncing(false)
              })
          }}
        >
          {syncing ? (
            <Loader2 className="size-3 animate-spin" />
          ) : (
            <ArrowDownToLine className="size-3" />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={4}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}
