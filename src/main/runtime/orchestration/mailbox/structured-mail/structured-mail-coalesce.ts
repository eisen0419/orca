import type { MessageRow } from '../../db/orchestration-records'
import type { OrchestrationDb } from '../../db/orchestration-db'

/** How long FYI-only mail waits before it starts an idle chat, so a burst lands in one turn. */
export const STRUCTURED_MAIL_COALESCE_MS = 2_000
/** How long `worker_done` mail waits when sibling dispatches are still active in the same run/session. */
export const STRUCTURED_MAIL_WORKER_DONE_COALESCE_MS = 3_000

type CoalesceFields = Pick<
  MessageRow,
  'type' | 'priority' | 'thread_id' | 'reply_to' | 'from_handle'
>

export function isFyi(message: CoalesceFields): boolean {
  return (
    message.type === 'status' &&
    message.priority === 'normal' &&
    !message.thread_id &&
    !message.reply_to &&
    !message.from_handle.startsWith('orca:')
  )
}

export function isCoalescibleWorkerDone(message: CoalesceFields): boolean {
  return (
    message.type === 'worker_done' &&
    message.priority === 'normal' &&
    !message.from_handle.startsWith('orca:')
  )
}

export function hasActiveSiblingDispatches(
  db: OrchestrationDb,
  mailboxHandle: string,
  sessionId: string
): boolean {
  try {
    const row = db.db
      .prepare(
        `SELECT EXISTS(
           SELECT 1 FROM dispatch_contexts
            WHERE status IN ('pending', 'dispatched')
              AND (creator_orca_session_id = ? OR creator_handle = ?)
         ) AS active`
      )
      .get(sessionId, mailboxHandle) as { active?: number } | undefined
    return Number(row?.active ?? 0) === 1
  } catch {
    return false
  }
}

/** Whether this mail may wait a moment before it starts an idle chat: only agent FYIs to a
 *  coordinator or bot, or normal `worker_done` reports while sibling workers are still active. */
export function coalescesBeforeIdleStart(
  mailboxHandle: string,
  batch: readonly CoalesceFields[],
  options?: { activeSiblings?: boolean }
): boolean {
  if (mailboxHandle.startsWith('dispatch:') || batch.length === 0) {
    return false
  }
  if (batch.every(isFyi)) {
    return true
  }
  return (
    options?.activeSiblings === true &&
    batch.every((msg) => isFyi(msg) || isCoalescibleWorkerDone(msg))
  )
}

/** Unread mail of this mailbox after `after` (a sequence): whether any of it needs immediate action, and the
 *  newest sequence seen. The inbox index seeks to `after`, so a wait reads each arrival once. */
function scanUnread(
  db: OrchestrationDb,
  mailboxHandle: string,
  after: number,
  allowWorkerDone: boolean
): { action: boolean; through: number } {
  const row = db.db
    .prepare(
      allowWorkerDone
        ? `SELECT MAX(sequence) AS through,
                  MAX(NOT (
                    ((type = 'status' AND thread_id IS NULL AND reply_to IS NULL) OR type = 'worker_done')
                    AND priority = 'normal' AND from_handle NOT LIKE 'orca:%'
                  )) AS action
             FROM messages
            WHERE to_handle = ? AND read = 0 AND sequence > ? AND delivered_at IS NULL`
        : `SELECT MAX(sequence) AS through,
                  MAX(NOT (type = 'status' AND priority = 'normal' AND thread_id IS NULL
                    AND reply_to IS NULL AND from_handle NOT LIKE 'orca:%')) AS action
             FROM messages
            WHERE to_handle = ? AND read = 0 AND sequence > ? AND delivered_at IS NULL`
    )
    .get(mailboxHandle, after)
  return {
    action: Number(row?.action ?? 0) === 1,
    through: Math.max(after, Number(row?.through ?? after))
  }
}

/** Per mailbox: FYI / sibling-worker-done mail waiting for the rest of its burst, and the timer that ends the wait. */
export class StructuredMailBurstWait {
  private readonly waiting = new Map<
    string,
    {
      fired: boolean
      through: number
      awaitingSiblings: boolean
      timer: ReturnType<typeof setTimeout>
    }
  >()

  constructor(
    private readonly deps: {
      /** A send would start a turn now; false when unreadable. */
      idle: (sessionId: string) => Promise<boolean>
      redrive: (mailboxHandle: string) => void
    }
  ) {}

  async holding(db: OrchestrationDb, mailboxHandle: string, sessionId: string): Promise<boolean> {
    const waiting = this.waiting.get(mailboxHandle)
    if (!waiting || waiting.fired) {
      return false
    }
    if (waiting.awaitingSiblings && !hasActiveSiblingDispatches(db, mailboxHandle, sessionId)) {
      return false
    }
    const scan = scanUnread(db, mailboxHandle, waiting.through, waiting.awaitingSiblings)
    if (scan.action) {
      return false
    }
    waiting.through = scan.through
    return (
      (await this.deps.idle(sessionId).catch(() => false)) === true &&
      this.waiting.get(mailboxHandle) === waiting
    )
  }

  async waits(
    db: OrchestrationDb,
    mailboxHandle: string,
    sessionId: string,
    batch: readonly CoalesceFields[]
  ): Promise<boolean> {
    if (this.waiting.has(mailboxHandle)) {
      this.end(mailboxHandle)
      return false
    }
    const hasWorkerDone = batch.some(isCoalescibleWorkerDone)
    const activeSiblings = hasWorkerDone
      ? hasActiveSiblingDispatches(db, mailboxHandle, sessionId)
      : false
    if (!coalescesBeforeIdleStart(mailboxHandle, batch, { activeSiblings })) {
      this.end(mailboxHandle)
      return false
    }
    if ((await this.deps.idle(sessionId).catch(() => false)) !== true) {
      return false
    }
    const scan = scanUnread(db, mailboxHandle, 0, activeSiblings)
    if (scan.action) {
      return false
    }
    const windowMs = activeSiblings
      ? STRUCTURED_MAIL_WORKER_DONE_COALESCE_MS
      : STRUCTURED_MAIL_COALESCE_MS
    const entry = {
      fired: false,
      through: scan.through,
      awaitingSiblings: activeSiblings,
      timer: setTimeout(() => {
        entry.fired = true
        this.deps.redrive(mailboxHandle)
      }, windowMs)
    }
    entry.timer.unref?.()
    this.waiting.set(mailboxHandle, entry)
    return true
  }

  end(mailboxHandle: string): void {
    const waiting = this.waiting.get(mailboxHandle)
    if (waiting) {
      clearTimeout(waiting.timer)
      this.waiting.delete(mailboxHandle)
    }
  }
}
