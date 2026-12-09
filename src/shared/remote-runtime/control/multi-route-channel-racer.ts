import { RemoteRuntimeClientError } from '../remote-runtime-client-error'
import type { RemoteRuntimeSocketLivenessOptions } from '../remote-runtime-socket-liveness'
import type {
  AuthenticatedRuntimeChannel,
  AuthenticatedRuntimeChannelOpener
} from './remote-runtime-authenticated-channel'
import { directRuntimeChannelOpener } from './remote-runtime-direct-authenticated-channel'
import type { SharedControlSocketCloseCause } from './remote-runtime-shared-control-types'
import {
  noteActiveMultiRoute,
  type RankedCandidateConnection
} from './multi-route-endpoint-ranking'
export {
  MULTI_ROUTE_UPGRADE_CHECK_INTERVAL_MS,
  MULTI_ROUTE_UPGRADE_PREFLIGHT_TIMEOUT_MS,
  MultiRouteUpgradeMonitor
} from './multi-route-upgrade-monitor'

export const MULTI_ROUTE_LAN_HEAD_START_MS = 500

export type MultiRouteCandidateOpener = {
  candidate: RankedCandidateConnection
  open: AuthenticatedRuntimeChannelOpener
}

export function buildCandidateChannelOpeners(
  candidates: readonly RankedCandidateConnection[],
  config: {
    clientCapabilities: readonly string[]
    liveness?: RemoteRuntimeSocketLivenessOptions
    relayOpener?: AuthenticatedRuntimeChannelOpener | null
  }
): MultiRouteCandidateOpener[] {
  const list: MultiRouteCandidateOpener[] = []
  for (const candidate of candidates) {
    if (candidate.tier === 'relay') {
      if (config.relayOpener) {
        list.push({ candidate, open: config.relayOpener })
      }
      continue
    }
    list.push({
      candidate,
      open: directRuntimeChannelOpener(candidate.connection, {
        clientCapabilities: config.clientCapabilities,
        liveness: config.liveness,
        // Non-loopback endpoints run zero-credential E2EE v2 preflight so pinned hostPublicKeyB64
        // is verified before any deviceToken frame is transmitted.
        probeV2: candidate.requiresZeroCredentialPreflight
      })
    })
  }
  return list
}

export function createMultiRouteChannelOpener(
  getOpeners: () => readonly MultiRouteCandidateOpener[],
  options?: {
    environmentId?: string
    headStartMs?: number
    onWinner?: (winner: RankedCandidateConnection) => void
  }
): AuthenticatedRuntimeChannelOpener {
  const headStartMs = options?.headStartMs ?? MULTI_ROUTE_LAN_HEAD_START_MS
  return (events) => {
    const openers = getOpeners()
    if (openers.length === 0) {
      return {
        ok: false,
        error: new RemoteRuntimeClientError(
          'remote_runtime_unavailable',
          'No candidate endpoints available for remote runtime.'
        )
      }
    }
    if (openers.length === 1) {
      const only = openers[0]!
      return only.open({
        ...events,
        onAuthenticated: () => {
          noteActiveMultiRoute(options?.environmentId, only.candidate)
          options?.onWinner?.(only.candidate)
          events.onAuthenticated()
        }
      })
    }

    let closedByOwner = false
    let winner: { entry: MultiRouteCandidateOpener; channel: AuthenticatedRuntimeChannel } | null =
      null
    let transportNotified = false
    let authNotified = false
    let finalClosed = false
    const failureHolder: {
      current: {
        error: RemoteRuntimeClientError
        cause: SharedControlSocketCloseCause
        close?: { code: number; reason: string }
      } | null
    } = { current: null }
    let headStartTimer: ReturnType<typeof setTimeout> | null = null
    let fallbackStarted = false

    const inFlight = new Map<number, AuthenticatedRuntimeChannel>()
    const closedChannels = new WeakSet<AuthenticatedRuntimeChannel>()
    const failedIndices = new Set<number>()
    const startedIndices = new Set<number>()
    const fastIndices: number[] = []
    const fallbackIndices: number[] = []
    openers.forEach((entry, idx) => {
      ;(entry.candidate.fastHeadStart ? fastIndices : fallbackIndices).push(idx)
    })

    const closeChannelOnce = (ch: AuthenticatedRuntimeChannel | null | undefined): void => {
      if (ch && !closedChannels.has(ch)) {
        closedChannels.add(ch)
        ch.close()
      }
    }

    const clearHeadStart = (): void => {
      if (headStartTimer !== null) {
        clearTimeout(headStartTimer)
        headStartTimer = null
      }
    }

    const closeLosers = (exceptIdx?: number): void => {
      clearHeadStart()
      for (const [idx, ch] of Array.from(inFlight.entries())) {
        if (idx !== exceptIdx) {
          inFlight.delete(idx)
          closeChannelOnce(ch)
        }
      }
    }

    const maybeFinishAllFailed = (): void => {
      if (winner || closedByOwner || finalClosed) {
        return
      }
      if (!fallbackStarted && fallbackIndices.length > 0) {
        const allFastFailed = fastIndices.every((idx) => failedIndices.has(idx))
        if (allFastFailed) {
          startFallbackGroup()
          return
        }
      }
      const totalExpected = fallbackStarted
        ? openers.length
        : fastIndices.length + (fallbackIndices.length === 0 ? 0 : 1)
      if (
        failedIndices.size >= openers.length ||
        (inFlight.size === 0 && failedIndices.size >= totalExpected)
      ) {
        finalClosed = true
        clearHeadStart()
        const failure = failureHolder.current ?? {
          error: new RemoteRuntimeClientError(
            'remote_runtime_unavailable',
            'All candidate routes to remote runtime failed.'
          ),
          cause: 'socket_error' as const
        }
        events.onClosed(failure.error, failure.cause, failure.close)
      }
    }

    const dialCandidate = (idx: number): void => {
      if (closedByOwner || winner || startedIndices.has(idx)) {
        return
      }
      startedIndices.add(idx)
      const entry = openers[idx]!
      let candidateChannel: AuthenticatedRuntimeChannel | null = null
      const opened = entry.open({
        onTransportOpen: () => {
          if (!closedByOwner && !transportNotified) {
            transportNotified = true
            events.onTransportOpen()
          }
        },
        onAuthenticating: () => {
          if (!closedByOwner && !winner && !authNotified) {
            authNotified = true
            events.onAuthenticating()
          }
        },
        onAuthenticated: () => {
          if (closedByOwner || winner) {
            inFlight.delete(idx)
            closeChannelOnce(candidateChannel)
            return
          }
          if (!candidateChannel) {
            return
          }
          winner = { entry, channel: candidateChannel }
          closeLosers(idx)
          noteActiveMultiRoute(options?.environmentId, entry.candidate)
          options?.onWinner?.(entry.candidate)
          events.onAuthenticated()
        },
        onText: (text) => void (winner?.entry === entry && events.onText(text)),
        onBinary: (bytes) => void (winner?.entry === entry && events.onBinary(bytes)),
        onAnswer: () => void (winner?.entry === entry && events.onAnswer()),
        onActivity: () => void (winner?.entry === entry && events.onActivity?.()),
        onRoundTrip: (rttMs) => void (winner?.entry === entry && events.onRoundTrip?.(rttMs)),
        onClosed: (error, cause, close) => {
          inFlight.delete(idx)
          if (winner?.entry === entry) {
            if (!finalClosed) {
              finalClosed = true
              events.onClosed(error, cause, close)
            }
            return
          }
          if (winner || closedByOwner) {
            return
          }
          failedIndices.add(idx)
          if (!failureHolder.current || entry.candidate.isPrimary) {
            failureHolder.current = { error, cause, close }
          }
          maybeFinishAllFailed()
        }
      })
      if (!opened.ok) {
        failedIndices.add(idx)
        if (!failureHolder.current || entry.candidate.isPrimary) {
          failureHolder.current = { error: opened.error, cause: 'socket_error' }
        }
        return
      }
      candidateChannel = opened.channel
      if (winner || closedByOwner) {
        closeChannelOnce(candidateChannel)
        return
      }
      inFlight.set(idx, candidateChannel)
    }

    const startFallbackGroup = (): void => {
      if (fallbackStarted || closedByOwner || winner) {
        return
      }
      fallbackStarted = true
      clearHeadStart()
      for (const idx of fallbackIndices) {
        dialCandidate(idx)
      }
      maybeFinishAllFailed()
    }

    if (fastIndices.length > 0 && fallbackIndices.length > 0) {
      for (const idx of fastIndices) {
        dialCandidate(idx)
      }
      if (fastIndices.every((idx) => failedIndices.has(idx))) {
        startFallbackGroup()
      } else if (!winner) {
        headStartTimer = setTimeout(startFallbackGroup, headStartMs)
        headStartTimer.unref?.()
      }
    } else {
      fallbackStarted = true
      openers.forEach((_entry, idx) => dialCandidate(idx))
    }

    if (!winner && inFlight.size === 0 && headStartTimer === null) {
      return {
        ok: false,
        error:
          failureHolder.current?.error ??
          new RemoteRuntimeClientError(
            'remote_runtime_unavailable',
            'Failed to open any candidate route.'
          )
      }
    }

    return {
      ok: true,
      channel: {
        state: () => {
          if (closedByOwner || finalClosed) {
            return 'closed'
          }
          if (winner) {
            return winner.channel.state()
          }
          return inFlight.size > 0 || headStartTimer !== null ? 'connecting' : 'closed'
        },
        sendText: (text) => (winner ? winner.channel.sendText(text) : false),
        sendBinary: (bytes) => (winner ? winner.channel.sendBinary(bytes) : false),
        close: () => {
          if (closedByOwner) {
            return
          }
          closedByOwner = true
          closeLosers()
          closeChannelOnce(winner?.channel)
        }
      }
    }
  }
}
