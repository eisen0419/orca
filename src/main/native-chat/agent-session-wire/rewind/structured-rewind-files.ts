import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { agentSessionAccountHomePath } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AgentSessionRewindRecord } from '../../../../shared/agent-session/lifecycle/rewind/agent-session-rewind'
import type { AgentSessionRewindReason } from '../../../../shared/agent-session/lifecycle/rewind/agent-session-rewind-reasons'
import { resolveSessionFilePath } from '../../session-file-resolver'
import type { StructuredAgentSessionMutationContext } from '../operations/structured-agent-session-mutation-context'
import { persistRewindRecord } from './structured-rewind-record'

/** Verify checkpoint availability, idle workspace, and unlocked index before mutating the provider. */
export async function checkStructuredRewindFilesAvailability(
  context: StructuredAgentSessionMutationContext,
  sessionId: string,
  itemId: string
): Promise<AgentSessionRewindReason | null> {
  if (!context.rewindCheckpoints) {
    return 'unsupported'
  }
  return context.rewindCheckpoints.preflightRestoreForRewind(sessionId, itemId)
}

export async function persistRefusedStructuredRewind(
  context: StructuredAgentSessionMutationContext,
  sessionId: string,
  prepared: AgentSessionRewindRecord,
  reason: AgentSessionRewindReason
): Promise<void> {
  const fence = context.deps.store.requireWritableRecord(sessionId).lease.runtimeFence
  await persistRewindRecord(context.deps.store, sessionId, fence, {
    ...prepared,
    phase: 'refused',
    reason
  })
  const currentJournal = context.sessions.get(sessionId)?.journal
  if (currentJournal) {
    context.publish(sessionId, currentJournal)
  }
}

async function cleanupUncommittedProviderForkFile(
  context: StructuredAgentSessionMutationContext,
  sessionId: string,
  prepared: AgentSessionRewindRecord
): Promise<void> {
  if (!prepared.providerFork?.materialized || !prepared.providerFork.throughEntryId) {
    return
  }
  const record = context.deps.store.getRecord(sessionId)
  if (!record || record.provider !== 'claude') {
    return
  }
  const claudeConfigDir =
    agentSessionAccountHomePath(record.accountHome ?? null) ?? join(homedir(), '.claude')
  const candidatePath = await resolveSessionFilePath('claude', prepared.providerFork.sessionId, {
    claudeProjectsDir: join(claudeConfigDir, 'projects')
  }).catch(() => null)
  if (candidatePath) {
    await rm(candidatePath, { force: true }).catch(() => undefined)
  }
}

/**
 * Restore files in the live call before committing `provider-succeeded` when the provider
 * has not irreversibly mutated its upstream history (e.g. fork/portable providers like Claude).
 * If restore fails and rolled back workspace + Auto-Memory cleanly, refuse atomically so
 * workspace, conversation journal, and external Auto-Memory remain 100% consistent.
 */
export async function finalizeStructuredRewindFiles(
  context: StructuredAgentSessionMutationContext,
  sessionId: string,
  fence: number,
  prepared: AgentSessionRewindRecord,
  restoreFiles: boolean,
  options?: { canRefuseOnRestoreFailure?: boolean }
): Promise<{
  filesRestored?: boolean
  filesRollbackIncomplete: boolean
  refusedReason?: AgentSessionRewindReason
}> {
  const { store } = context.deps
  if (!restoreFiles || !context.rewindCheckpoints) {
    await persistRewindRecord(store, sessionId, fence, {
      ...prepared,
      phase: 'provider-succeeded'
    })
    return { filesRollbackIncomplete: false }
  }
  if (!options?.canRefuseOnRestoreFailure) {
    await persistRewindRecord(store, sessionId, fence, {
      ...prepared,
      phase: 'provider-succeeded'
    })
  }
  const restored = await context.rewindCheckpoints.restoreForRewind(
    sessionId,
    prepared.itemId,
    prepared.operationId
  )
  const filesRollbackIncomplete = !restored.ok && restored.rollbackIncomplete === true
  if (!restored.ok && options?.canRefuseOnRestoreFailure && !filesRollbackIncomplete) {
    await cleanupUncommittedProviderForkFile(context, sessionId, prepared)
    await persistRefusedStructuredRewind(context, sessionId, prepared, restored.reason)
    return {
      filesRestored: false,
      filesRollbackIncomplete: false,
      refusedReason: restored.reason
    }
  }
  await persistRewindRecord(store, sessionId, fence, {
    ...prepared,
    phase: 'provider-succeeded',
    filesRestored: restored.ok,
    ...(filesRollbackIncomplete ? { filesRollbackIncomplete: true } : {})
  })
  return {
    filesRestored: restored.ok,
    filesRollbackIncomplete
  }
}
