import { describe, expect, it } from 'vitest'
import {
  COMMAND_OUTPUT_FLOOD_THROTTLE_MS,
  COMMAND_OUTPUT_NORMAL_THROTTLE_MS,
  COMMAND_OUTPUT_RING_THRESHOLD_BYTES,
  CommandOutputBackpressureHub
} from './command-output-backpressure'

describe('CommandOutputBackpressureHub', () => {
  it('throttles at 100ms below 16KB, switches to 500ms + 16KB tail preview above 16KB, and suppresses intermediate running SQLite writes', () => {
    let now = 1_000
    const scheduled: { delay: number; run: () => void }[] = []
    const published: string[] = []

    const hub = new CommandOutputBackpressureHub({
      now: () => now,
      schedule: (run, delay) => {
        const entry = { delay, run }
        scheduled.push(entry)
        return () => {
          const idx = scheduled.indexOf(entry)
          if (idx !== -1) {
            scheduled.splice(idx, 1)
          }
        }
      },
      onLivePublishDue: (key) => published.push(`${key}@${now}`)
    })

    // First small chunk publishes immediately and permits initial SQLite baseline save
    hub.noteCommandOutput('cmd-1', 512)
    expect(published).toEqual(['cmd-1@1000'])
    expect(hub.shouldSuppressRunningCheckpoint('cmd-1', 512, false)).toBe(false)
    hub.notePersisted('cmd-1')

    // Second small chunk 20ms later schedules a 100ms-window trailing publish (80ms remaining)
    now = 1_020
    hub.noteCommandOutput('cmd-1', 1024)
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]?.delay).toBe(COMMAND_OUTPUT_NORMAL_THROTTLE_MS - 20)

    // Advance past 100ms and cross 16KB flood threshold
    now = 1_150
    scheduled.shift()?.run()
    now = 1_200
    const bigLength = COMMAND_OUTPUT_RING_THRESHOLD_BYTES + 20_000
    hub.noteCommandOutput('cmd-1', bigLength)
    expect(hub.isFlooding('cmd-1')).toBe(true)
    expect(scheduled.at(-1)?.delay).toBe(COMMAND_OUTPUT_FLOOD_THROTTLE_MS - 50)

    // Intermediate running SQLite checkpoints are suppressed, while final force=true completion is allowed
    expect(hub.shouldSuppressRunningCheckpoint('cmd-1', bigLength, false)).toBe(true)
    expect(hub.shouldSuppressRunningCheckpoint('cmd-1', bigLength, true)).toBe(false)

    // Tail preview caps output to <= 16KB + omission header
    const floodText = Array.from(
      { length: 2_000 },
      (_, i) => `line-${i}: compiler output payload`
    ).join('\n')
    const preview = hub.formatLivePreview(floodText)
    expect(preview).toContain('KB omitted during live output flood')
    expect(preview).toContain('line-1999: compiler output payload')
    expect(preview.length).toBeLessThanOrEqual(COMMAND_OUTPUT_RING_THRESHOLD_BYTES + 128)
  })
})
