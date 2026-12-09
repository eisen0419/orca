import { describe, expect, it } from 'vitest'
import { coalescesBeforeIdleStart } from './structured-mail-coalesce'

describe('structured-mail worker_done sibling coalescing', () => {
  it('coalesces normal worker_done mail only while sibling dispatches remain active and never holds urgent messages', () => {
    const workerDone = {
      type: 'worker_done' as const,
      priority: 'normal' as const,
      thread_id: null,
      reply_to: null,
      from_handle: 'dispatch:d1'
    }
    const urgentQuestion = {
      type: 'question' as const,
      priority: 'high' as const,
      thread_id: 't1',
      reply_to: null,
      from_handle: 'dispatch:d2'
    }
    expect(
      coalescesBeforeIdleStart('orca_session_id:s1', [workerDone], { activeSiblings: false })
    ).toBe(false)
    expect(
      coalescesBeforeIdleStart('orca_session_id:s1', [workerDone], { activeSiblings: true })
    ).toBe(true)
    expect(
      coalescesBeforeIdleStart('orca_session_id:s1', [workerDone, urgentQuestion], {
        activeSiblings: true
      })
    ).toBe(false)
  })
})
