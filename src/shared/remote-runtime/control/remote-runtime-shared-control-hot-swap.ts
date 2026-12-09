import type {
  AuthenticatedRuntimeChannel,
  AuthenticatedRuntimeChannelEvents,
  AuthenticatedRuntimeChannelOpener
} from './remote-runtime-authenticated-channel'
import { openPreparedSharedControlChannel } from './remote-runtime-shared-control-open'
import { rejectSharedControlReadyWaiters } from './remote-runtime-shared-control-state'
import { readSharedControlChannelFrame } from './remote-runtime-shared-control-frame-dispatch'
import type { SharedControlBinaryChannels } from './remote-runtime-shared-control-binary-channels'
import type { SharedControlRetiredRequestIds } from '../requests/remote-runtime-shared-control-retired-request-ids'
import type {
  RemoteRuntimeSharedControlConnectionOptions,
  SharedControlLogicalSubscription,
  SharedControlPendingRequest,
  SharedControlReadyWaiter,
  SharedControlSocketClosed
} from './remote-runtime-shared-control-types'

export function buildSharedControlChannelEvents(input: {
  isCurrent: () => boolean
  environmentId?: string
  pendingRequests: Map<string, SharedControlPendingRequest<unknown>>
  subscriptions: Map<string, SharedControlLogicalSubscription<unknown>>
  retiredRequestIds: SharedControlRetiredRequestIds
  deviceToken: string
  send: (payload: unknown) => boolean
  binaryChannels: SharedControlBinaryChannels | null
  generation: number
  armReadyDeadline: () => void
  onAuthenticating: () => void
  onAuthenticated: () => void
  noteAnswer: () => void
  onAnswered?: () => void
  markRoundTrip: (rttMs: number) => void
  markClose: (close: { code: number; reason: string }) => void
  handleSocketClosed: SharedControlSocketClosed
}): AuthenticatedRuntimeChannelEvents {
  const read = (frame: string | Uint8Array<ArrayBufferLike>): false | void =>
    input.isCurrent() &&
    readSharedControlChannelFrame(frame, {
      environmentId: input.environmentId,
      pendingRequests: input.pendingRequests,
      subscriptions: input.subscriptions,
      retiredRequestIds: input.retiredRequestIds,
      deviceToken: input.deviceToken,
      send: input.send,
      binaryChannels: input.binaryChannels,
      fail: (error) => input.handleSocketClosed(error, input.generation, 'protocol_error')
    })
  return {
    onTransportOpen: () => input.isCurrent() && input.armReadyDeadline(),
    onAuthenticating: () => void (input.isCurrent() && input.onAuthenticating()),
    onAuthenticated: () => void (input.isCurrent() && input.onAuthenticated()),
    onText: read,
    onBinary: read,
    onAnswer: () => void (input.isCurrent() && input.noteAnswer()),
    onActivity: () => void (input.isCurrent() && input.onAnswered?.()),
    onRoundTrip: (rttMs) => void (input.isCurrent() && input.markRoundTrip(rttMs)),
    onClosed: (error, cause, close) => {
      if (close && input.isCurrent()) {
        input.markClose(close)
      }
      input.handleSocketClosed(error, input.generation, cause)
    }
  }
}

export function canHotSwapReadySharedControl(input: {
  ready: boolean
  intentionallyClosed: boolean
  opening: number | null
  pendingRequestCount: number
  subscriptions: ReadonlyMap<string, SharedControlLogicalSubscription>
}): boolean {
  if (!input.ready || input.intentionallyClosed || input.opening !== null) {
    return false
  }
  if (input.pendingRequestCount > 0) {
    return false
  }
  for (const sub of input.subscriptions.values()) {
    if (
      !sub.closed &&
      (sub.binaryChannel !== undefined || sub.awaitingResubscribe || sub.closeAfterReady)
    ) {
      return false
    }
  }
  return true
}

export function executeSharedControlChannelHotSwap(input: {
  opener: AuthenticatedRuntimeChannelOpener
  timeoutMs: number
  canSwap: () => boolean
  promote: (candidate: AuthenticatedRuntimeChannel) => AuthenticatedRuntimeChannelEvents
}): Promise<boolean> {
  if (!input.canSwap()) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    let liveEvents: AuthenticatedRuntimeChannelEvents | null = null
    let candidate: AuthenticatedRuntimeChannel | null = null
    const finish = (ok: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(deadline)
      if (!ok) {
        candidate?.close()
      }
      resolve(ok)
    }
    const deadline = setTimeout(() => finish(false), input.timeoutMs)
    deadline.unref?.()
    const opened = input.opener({
      onTransportOpen: () => {},
      onAuthenticating: () => {},
      onAuthenticated: () => {
        if (settled || !candidate || !input.canSwap()) {
          finish(false)
          return
        }
        liveEvents = input.promote(candidate)
        finish(true)
      },
      onText: (text) => liveEvents?.onText(text),
      onBinary: (bytes) => liveEvents?.onBinary(bytes),
      onAnswer: () => liveEvents?.onAnswer(),
      onActivity: () => liveEvents?.onActivity?.(),
      onRoundTrip: (rttMs) => liveEvents?.onRoundTrip?.(rttMs),
      onClosed: (error, cause, close) => {
        if (liveEvents) {
          liveEvents.onClosed(error, cause, close)
        } else {
          finish(false)
        }
      }
    })
    if (!opened.ok) {
      finish(false)
      return
    }
    candidate = opened.channel
    if (settled) {
      candidate.close()
    }
  })
}

export function dialSharedControlChannelGeneration(
  options: RemoteRuntimeSharedControlConnectionOptions,
  _generation: number,
  readyWaiters: SharedControlReadyWaiter[],
  opener: AuthenticatedRuntimeChannelOpener,
  events: AuthenticatedRuntimeChannelEvents,
  hooks: {
    isCurrent: () => boolean
    isClosed: () => boolean
    clearOpening: () => void
    hasSubs: () => boolean
    onAccepted: (channel: AuthenticatedRuntimeChannel) => void
    onFailedOpen: (
      error: Extract<ReturnType<AuthenticatedRuntimeChannelOpener>, { ok: false }>['error']
    ) => void
  }
): void {
  const demand = readyWaiters.length > 0
  void openPreparedSharedControlChannel(options, {
    current: () => hooks.isCurrent() && !hooks.isClosed(),
    prepared: hooks.clearOpening,
    hasDemand: () => !demand || readyWaiters.length > 0 || hooks.hasSubs(),
    refuse: (err) => rejectSharedControlReadyWaiters(readyWaiters, err),
    opener,
    events,
    accept: (opened) => {
      if (!opened.ok) {
        hooks.onFailedOpen(opened.error)
        return
      }
      hooks.onAccepted(opened.channel)
    }
  }).catch((error: unknown) => {
    if (hooks.isCurrent()) {
      hooks.clearOpening()
      const err = error instanceof Error ? error : new Error(String(error))
      rejectSharedControlReadyWaiters(readyWaiters, err)
    }
  })
}
