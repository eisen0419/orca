export const COMMAND_OUTPUT_RING_THRESHOLD_BYTES = 16 * 1024
export const COMMAND_OUTPUT_NORMAL_THROTTLE_MS = 100
export const COMMAND_OUTPUT_FLOOD_THROTTLE_MS = 500
export const COMMAND_OUTPUT_PREVIEW_TAIL_BYTES = 16 * 1024

type CommandOutputTrackState = {
  floodMode: boolean
  baselinePersisted: boolean
  lastLivePublishAt: number | undefined
  cancelScheduledPublish: (() => void) | null
}

/**
 * Throttles high-frequency running command output floods (`CommandOutputHub` style):
 * - `<= 16 KB`: 100 ms live cadence + normal checkpointing;
 * - `> 16 KB`: switches to a 16 KB tail ring preview pushed at 500 ms cadence and bypasses
 *   intermediate running SQLite row rewrites until final completion/eviction.
 */
export class CommandOutputBackpressureHub {
  private readonly items = new Map<string, CommandOutputTrackState>()

  constructor(
    private readonly deps: {
      now: () => number
      schedule: (run: () => void, ms: number) => () => void
      onLivePublishDue: (key: string) => void
    }
  ) {}

  private ensure(key: string): CommandOutputTrackState {
    let state = this.items.get(key)
    if (!state) {
      state = {
        floodMode: false,
        baselinePersisted: false,
        lastLivePublishAt: undefined,
        cancelScheduledPublish: null
      }
      this.items.set(key, state)
    }
    return state
  }

  noteCommandOutput(key: string, charLength: number): void {
    const state = this.ensure(key)
    if (charLength > COMMAND_OUTPUT_RING_THRESHOLD_BYTES) {
      state.floodMode = true
    }
    const throttleMs = state.floodMode
      ? COMMAND_OUTPUT_FLOOD_THROTTLE_MS
      : COMMAND_OUTPUT_NORMAL_THROTTLE_MS
    const now = this.deps.now()
    if (state.lastLivePublishAt === undefined || now - state.lastLivePublishAt >= throttleMs) {
      state.cancelScheduledPublish?.()
      state.cancelScheduledPublish = null
      state.lastLivePublishAt = now
      this.deps.onLivePublishDue(key)
      return
    }
    if (state.cancelScheduledPublish !== null) {
      return
    }
    const waitMs = Math.max(1, throttleMs - (now - state.lastLivePublishAt))
    state.cancelScheduledPublish = this.deps.schedule(() => {
      state.cancelScheduledPublish = null
      state.lastLivePublishAt = this.deps.now()
      this.deps.onLivePublishDue(key)
    }, waitMs)
  }

  /**
   * Suppress intermediate running SQLite checkpoint rewrites once output crosses 16 KB
   * (after at least one initial running baseline row has been persisted).
   */
  shouldSuppressRunningCheckpoint(key: string, charLength: number, force: boolean): boolean {
    if (force) {
      return false
    }
    const state = this.items.get(key)
    if (!state) {
      return false
    }
    if (charLength > COMMAND_OUTPUT_RING_THRESHOLD_BYTES) {
      state.floodMode = true
    }
    return state.floodMode && state.baselinePersisted
  }

  notePersisted(key: string): void {
    const state = this.ensure(key)
    state.baselinePersisted = true
  }

  isFlooding(key: string): boolean {
    return this.items.get(key)?.floodMode === true
  }

  resolveLiveText(
    key: string,
    isText: boolean,
    isCommand: boolean,
    maxLength: number,
    readTextWithin: (k: string, max: number) => string | undefined,
    readFullSnapshot: (k: string) => string | undefined
  ): string | undefined {
    if (isText) {
      return readTextWithin(key, maxLength)
    }
    if (isCommand) {
      if (this.isFlooding(key)) {
        const snap = readFullSnapshot(key)
        return snap ? this.formatLivePreview(snap, maxLength) : undefined
      }
      return readTextWithin(key, maxLength)
    }
    return undefined
  }

  /** Build a bounded 16 KB tail preview avoiding mid-surrogate splits. */
  formatLivePreview(text: string, maxChars = COMMAND_OUTPUT_PREVIEW_TAIL_BYTES): string {
    const limit = Math.min(maxChars, COMMAND_OUTPUT_PREVIEW_TAIL_BYTES)
    if (text.length <= limit) {
      return text
    }
    let start = text.length - limit
    const code = text.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff && start < text.length) {
      start += 1
    }
    const omittedKb = Math.max(1, Math.round(start / 1024))
    const newlineIdx = text.indexOf('\n', start)
    const cleanTail =
      newlineIdx !== -1 && newlineIdx - start < 256 ? text.slice(newlineIdx + 1) : text.slice(start)
    return `[... ${omittedKb} KB omitted during live output flood ...]\n${cleanTail}`
  }

  forget(key: string): void {
    const state = this.items.get(key)
    if (state) {
      state.cancelScheduledPublish?.()
      this.items.delete(key)
    }
  }

  dispose(): void {
    for (const state of this.items.values()) {
      state.cancelScheduledPublish?.()
    }
    this.items.clear()
  }
}
