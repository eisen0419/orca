import { SharedControlRequests } from './remote-runtime-shared-control-requests'
import * as pairing from '../pairing/paired-runtime-connection'
import {
  closeOwnedSharedControlSocket,
  handleOwnedSharedControlClosed,
  type SharedControlLifecycleContext
} from './remote-runtime-shared-control-lifecycle'
import {
  buildSharedControlChannelEvents,
  canHotSwapReadySharedControl,
  dialSharedControlChannelGeneration,
  executeSharedControlChannelHotSwap
} from './remote-runtime-shared-control-hot-swap'
import type {
  AuthenticatedRuntimeChannel,
  AuthenticatedRuntimeChannelOpener
} from './remote-runtime-authenticated-channel'
import { controlChannelOpener } from './remote-runtime-direct-authenticated-channel'
import type { SharedControlBinaryChannels } from './remote-runtime-shared-control-binary-channels'
import { resolveSharedControlReadyWaiters } from './remote-runtime-shared-control-state'
import { controlBinaryChannels, releaseControlOneLink } from './remote-runtime-one-link'
import * as sharedControlReady from './remote-runtime-shared-control-ready'
import * as sharedControlProtocol from './remote-runtime-shared-control-protocol'
import { SharedControlReconnectScheduler } from './remote-runtime-shared-control-reconnect'
import { SharedControlRetiredRequestIds } from '../requests/remote-runtime-shared-control-retired-request-ids'
import { SharedControlReadinessTimer } from './remote-runtime-shared-control-stability'
import * as socketClose from './remote-runtime-shared-control-socket-close'
import { SharedControlSocketGeneration } from './remote-runtime-shared-control-socket-generation'
import { refreshRemoteRuntimeSharedControl } from './remote-runtime-shared-control-refresh'
import { SharedControlDiagnosticsTracker } from './remote-runtime-shared-control-diagnostics'
import { ensureSharedControlReady } from './remote-runtime-shared-control-ready-wait'
import * as sharedControlActions from './remote-runtime-shared-control-connection-actions'
import type * as SharedControlTypes from './remote-runtime-shared-control-types'
import { closeSharedControlConnectionSubscription } from '../requests/remote-runtime-shared-control-subscription-close'
type PendingRequest = SharedControlTypes.SharedControlPendingRequest<unknown>
type LogicalSubscription = SharedControlTypes.SharedControlLogicalSubscription<unknown>

export class RemoteRuntimeSharedControlConnection {
  private state: SharedControlTypes.SharedControlConnectionState = 'closed'
  private channel: AuthenticatedRuntimeChannel | null = null
  private readonly reconnect = new SharedControlReconnectScheduler()
  private readonly readiness: SharedControlReadinessTimer
  private intentionallyClosed = false
  private readonly diagnostics: SharedControlDiagnosticsTracker
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly subscriptions = new Map<string, LogicalSubscription>()
  private readonly retiredRequestIds = new SharedControlRetiredRequestIds()
  private readonly readyWaiters: SharedControlTypes.SharedControlReadyWaiter[] = []
  private opening: number | null = null
  private retryEpoch = 0
  private everReady = false
  /** Changes whenever the socket does, so two calls can prove they shared one socket. */
  readonly socketGeneration = new SharedControlSocketGeneration()

  private readonly requests = new SharedControlRequests({
    connection: () => this.connection,
    pendingRequests: this.pendingRequests,
    subscriptions: this.subscriptions,
    retiredRequestIds: this.retiredRequestIds,
    ensureReady: (timeoutMs, signal) => this.ensureReadyWithTimeout(timeoutMs, signal),
    sendEncrypted: (payload) => this.sendEncrypted(payload),
    closeSubscription: (id) => this.closeSubscription(id),
    captureSendGuard: () => this.socketGeneration.captureReady(() => this.isReady()),
    wire: () => ({ state: this.state, channel: this.channel }),
    binaryChannels: () => this.binaryChannels
  })
  /** Binary streams sharing this one connection; null keeps them on sockets of their own. */
  private readonly binaryChannels: SharedControlBinaryChannels | null

  constructor(
    private readonly connection: pairing.PairedRuntimeConnection,
    private readonly options: SharedControlTypes.RemoteRuntimeSharedControlConnectionOptions = {}
  ) {
    const { pendingRequests, subscriptions } = this
    this.diagnostics = new SharedControlDiagnosticsTracker(options, () => ({
      state: this.state,
      reconnecting: this.reconnect.isScheduled,
      pendingRequestCount: pendingRequests.size,
      subscriptionCount: subscriptions.size,
      reconnectAttempt: this.reconnect.attemptCount,
      unresponsiveSince: this.readiness.unresponsiveSince
    }))
    const probe = (ms: number) => this.request('status.get', { probe: true }, ms)
    const isOpen = () => this.channel?.state() === 'open'
    const resetAttempt = () => this.reconnect.resetAttempt()
    this.readiness = new SharedControlReadinessTimer(options, {
      getState: () => this.state,
      isOpen,
      resetAttempt,
      retire: this.handleSocketClosed,
      probe,
      onHealthChanged: this.publishDiagnostics
    })
    const send = (frame: Uint8Array<ArrayBufferLike>) =>
      this.isReady() && this.channel!.sendBinary(frame)
    this.binaryChannels = controlBinaryChannels(this, {
      connection,
      enabled: options.binaryChannels,
      subscriptions,
      send
    })
  }
  readonly request: SharedControlRequests['request'] = (...args) => this.requests.request(...args)
  readonly subscribe: SharedControlRequests['subscribe'] = (...args) =>
    this.requests.subscribe(...args)
  close(error?: Error): void {
    releaseControlOneLink(this)
    this.intentionallyClosed = true
    this.opening = null
    this.retryEpoch += 1
    this.socketGeneration.invalidate()
    this.reconnect.clear()
    const notifyEnded = socketClose.channelStreamsEndedByClose(this.subscriptions)
    Array.from(this.subscriptions.keys()).forEach((id) => this.closeSubscription(id))
    this.closeSocket(error)
    notifyEnded()
    this.publishDiagnostics()
  }
  readonly retryNow = (): boolean => this.reconnect.retryNow()
  pauseStandingRetry(): void {
    if (this.subscriptions.size === 0) {
      this.retryEpoch += 1
      this.reconnect.clear()
      this.publishDiagnostics()
    }
  }
  private readonly publishDiagnostics = (): void => this.diagnostics.publish()
  isReady = (): boolean =>
    sharedControlReady.isSharedControlReady({ state: this.state, channel: this.channel })
  getDiagnostics = (): SharedControlTypes.RemoteRuntimeSharedConnectionDiagnostics =>
    this.diagnostics.get()
  reconnectNow(): void {
    const opts = { preserveReadyWaitersAndPendingRequests: true }
    const close = (err?: Error) => this.closeSocket(err, opts)
    refreshRemoteRuntimeSharedControl({
      intentionallyClosed: this.intentionallyClosed,
      ready: this.isReady(),
      close,
      open: () => this.open()
    })
  }
  private ensureReadyWithTimeout(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const open = () => sharedControlReady.openIfChannelClosed(this.channel, () => this.open())
    const { state, channel, readyWaiters } = this
    return ensureSharedControlReady({ state, channel, readyWaiters, timeoutMs, signal, open })
  }

  private createChannelEvents(generation: number) {
    const { pendingRequests, subscriptions, retiredRequestIds, binaryChannels } = this
    return buildSharedControlChannelEvents({
      isCurrent: () => this.socketGeneration.isCurrent(generation),
      environmentId: this.options.environmentId,
      pendingRequests,
      subscriptions,
      retiredRequestIds,
      deviceToken: pairing.pairedRuntimeConnectionToken(this.connection),
      send: this.sendEncrypted,
      binaryChannels,
      generation,
      armReadyDeadline: () => this.readiness.armReadyDeadline(generation),
      onAuthenticating: () =>
        void ((this.state = 'awaiting_authenticated'), this.publishDiagnostics()),
      onAuthenticated: () => this.markAuthenticated(generation),
      noteAnswer: () => this.readiness.noteAnswer(),
      onAnswered: this.options.onAnswered,
      markRoundTrip: (rttMs) => this.diagnostics.markRoundTrip(rttMs),
      markClose: (close) => this.diagnostics.markClose(close),
      handleSocketClosed: this.handleSocketClosed
    })
  }

  private notifyChannelReady(generation: number): void {
    this.diagnostics.markReady()
    this.options.onReady?.()
    this.publishDiagnostics()
    this.readiness.scheduleStableReset(generation)
  }

  /** Seamlessly promote an authenticated faster-route channel (e.g. LAN) without dropping `'ready'` state. */
  tryHotSwapBetterChannel(
    opener: AuthenticatedRuntimeChannelOpener,
    timeoutMs = 4_000
  ): Promise<boolean> {
    return executeSharedControlChannelHotSwap({
      opener,
      timeoutMs,
      canSwap: () =>
        canHotSwapReadySharedControl({
          ready: this.isReady(),
          intentionallyClosed: this.intentionallyClosed,
          opening: this.opening,
          pendingRequestCount: this.pendingRequests.size,
          subscriptions: this.subscriptions
        }),
      promote: (candidate) => {
        const prev = this.channel
        const nextGen = this.socketGeneration.begin()
        this.channel = candidate
        this.notifyChannelReady(nextGen)
        this.replaySubscriptions()
        prev?.close()
        return this.createChannelEvents(nextGen)
      }
    })
  }

  private open(): void {
    if (this.opening !== null || this.intentionallyClosed) {
      return
    }
    this.reconnect.clear()
    const gen = this.socketGeneration.begin()
    this.opening = gen
    const opener = controlChannelOpener(this.connection, this.options, this.binaryChannels !== null)
    dialSharedControlChannelGeneration(
      this.options,
      gen,
      this.readyWaiters,
      opener,
      this.createChannelEvents(gen),
      {
        isCurrent: () => this.socketGeneration.isCurrent(gen),
        isClosed: () => this.intentionallyClosed,
        clearOpening: () => void (this.opening = null),
        hasSubs: () => this.subscriptions.size > 0,
        onFailedOpen: (err) => this.handleSocketClosed(err, gen, 'socket_error'),
        onAccepted: (ch) => {
          this.diagnostics.markSocketOpened()
          this.channel = ch
          this.state = 'awaiting_ready'
          this.publishDiagnostics()
        }
      }
    )
  }

  private markAuthenticated(generation: number): void {
    this.state = 'ready'
    this.notifyChannelReady(generation)
    resolveSharedControlReadyWaiters(this.readyWaiters)
    this.replaySubscriptions()
  }

  private replaySubscriptions(): void {
    const deviceToken = pairing.pairedRuntimeConnectionToken(this.connection)
    this.everReady = sharedControlActions.replayRuntimeControlSubscriptions({
      subscriptions: this.subscriptions,
      deviceToken,
      send: this.sendEncrypted,
      tagReplayedResponses: this.everReady
    })
  }

  private closeSubscription(requestId: string): void {
    this.binaryChannels?.close(this.subscriptions.get(requestId))
    const { subscriptions, retiredRequestIds, sendEncrypted: send } = this
    const deviceToken = pairing.pairedRuntimeConnectionToken(this.connection)
    closeSharedControlConnectionSubscription({
      subscriptions,
      retiredRequestIds,
      requestId,
      deviceToken,
      send
    })
  }

  private readonly sendEncrypted = (payload: unknown): boolean =>
    sharedControlProtocol.sendSharedControlEncrypted({
      state: this.state,
      channel: this.channel,
      payload
    })

  private lifecycleCtx(): SharedControlLifecycleContext {
    return {
      options: this.options,
      socketGeneration: this.socketGeneration,
      reconnect: this.reconnect,
      pendingRequests: this.pendingRequests,
      subscriptions: this.subscriptions,
      readyWaiters: this.readyWaiters,
      getState: () => this.state,
      getChannel: () => this.channel,
      getEverReady: () => this.everReady,
      getRetryEpoch: () => this.retryEpoch,
      isClosedOrOpening: () =>
        this.intentionallyClosed || this.state !== 'closed' || this.opening !== null,
      lastClose: () => this.getDiagnostics().lastClose,
      markSocketClosed: (close) => this.diagnostics.markSocketClosed(close),
      markError: (msg) => this.diagnostics.markError(msg),
      clearReadinessTimer: () => this.readiness.clear(),
      resetClosedFields: () =>
        void ((this.channel = null), (this.state = 'closed'), this.publishDiagnostics()),
      open: () => this.open(),
      publishDiagnostics: this.publishDiagnostics
    }
  }

  private readonly handleSocketClosed: SharedControlTypes.SharedControlSocketClosed = (
    refused,
    gen,
    cause
  ) => handleOwnedSharedControlClosed(this.lifecycleCtx(), refused, gen, cause)

  private closeSocket(error?: Error, options: SharedControlTypes.CloseSocketOptions = {}): void {
    closeOwnedSharedControlSocket(this.lifecycleCtx(), error, options)
  }
}
