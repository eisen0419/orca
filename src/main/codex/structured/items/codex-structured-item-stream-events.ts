import {
  codexStructuredItemKey,
  MAX_CODEX_ITEM_STREAM_PENDING_PATCH_BYTES,
  type CodexPendingPatchStore
} from './codex-structured-item-stream-bounds'
import { codexJournalItem } from './codex-structured-item-translation'
import type {
  CodexItemStreamState,
  CodexStructuredItemStreamAdmission,
  CodexStructuredItemStreamHandleResult
} from './codex-structured-item-stream-contracts'

export const CODEX_ITEM_STREAM_TYPES = {
  'item/agentMessage/delta': 'agentMessage',
  'item/plan/delta': 'plan',
  'item/commandExecution/outputDelta': 'commandExecution',
  'item/fileChange/outputDelta': 'fileChange',
  'item/reasoning/summaryTextDelta': 'reasoning',
  'item/reasoning/textDelta': 'reasoning'
} as const

export const PATCH_UPDATED_METHOD = 'item/fileChange/patchUpdated'
export const REASONING_PART_METHOD = 'item/reasoning/summaryPartAdded'
export const TERMINAL_INTERACTION_METHOD = 'item/commandExecution/terminalInteraction'

export function readCodexItemStreamRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

export function readCodexItemStreamString(
  source: Record<string, unknown>,
  key: string
): string | null {
  const value = source[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function codexPatchChangeBytes(changes: readonly unknown[]): number {
  let total = 0
  for (const change of changes) {
    const record = readCodexItemStreamRecord(change)
    const path = readCodexItemStreamString(record, 'path')
    const diff = readCodexItemStreamString(record, 'diff')
    if (path && diff) {
      total += Buffer.byteLength(path, 'utf8') + Buffer.byteLength(diff, 'utf8') + 1
      if (total > MAX_CODEX_ITEM_STREAM_PENDING_PATCH_BYTES) {
        return total
      }
    }
  }
  return total
}

const ADMITTED: CodexStructuredItemStreamHandleResult = {
  handled: true,
  admission: { accepted: true }
}
const BACKPRESSURED: CodexStructuredItemStreamHandleResult = {
  handled: true,
  admission: { accepted: false, reason: 'backpressure' }
}

export function handleCodexPatchUpdatedStreamEvent(input: {
  threadId: string
  itemId: string | null
  params: unknown
  paramsRecord: Record<string, unknown>
  flushStream: (key: string) => boolean
  ensureState: (threadId: string, id: string, type: string, params: unknown) => CodexItemStreamState
  pendingPatches: CodexPendingPatchStore
  flushPatch: (key: string) => CodexStructuredItemStreamAdmission
}): CodexStructuredItemStreamHandleResult {
  if (!input.itemId || !Array.isArray(input.paramsRecord.changes)) {
    return ADMITTED
  }
  if (
    codexPatchChangeBytes(input.paramsRecord.changes) > MAX_CODEX_ITEM_STREAM_PENDING_PATCH_BYTES
  ) {
    return BACKPRESSURED
  }
  const key = codexStructuredItemKey(input.threadId, input.itemId)
  const streamFlushed = input.flushStream(key)
  const state = input.ensureState(input.threadId, input.itemId, 'fileChange', input.params)
  state.item = { ...state.item, changes: input.paramsRecord.changes }
  const translated = codexJournalItem(state.item)
  if (translated.body) {
    if (!input.pendingPatches.put(key, { identity: state.identity, body: translated.body })) {
      return BACKPRESSURED
    }
    if (streamFlushed) {
      const admission = input.flushPatch(key)
      if (!admission.accepted) {
        return { handled: true, admission }
      }
    }
  }
  return ADMITTED
}
