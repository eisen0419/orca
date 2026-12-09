import type { AuthenticatedRuntimeChannel } from './remote-runtime-authenticated-channel'
import { schedulePreparedControlRetry } from './remote-runtime-shared-control-hold'
import type { SharedControlReconnectScheduler } from './remote-runtime-shared-control-reconnect'
import { closeSharedControlAfterError } from './remote-runtime-shared-control-refusal'
import * as socketClose from './remote-runtime-shared-control-socket-close'
import type { SharedControlSocketGeneration } from './remote-runtime-shared-control-socket-generation'
import type * as SharedControlTypes from './remote-runtime-shared-control-types'

export type SharedControlLifecycleContext = {
  options: SharedControlTypes.RemoteRuntimeSharedControlConnectionOptions
  socketGeneration: SharedControlSocketGeneration
  reconnect: SharedControlReconnectScheduler
  pendingRequests: Map<string, SharedControlTypes.SharedControlPendingRequest<unknown>>
  subscriptions: Map<string, SharedControlTypes.SharedControlLogicalSubscription<unknown>>
  readyWaiters: SharedControlTypes.SharedControlReadyWaiter[]
  getState: () => SharedControlTypes.SharedControlConnectionState
  getChannel: () => AuthenticatedRuntimeChannel | null
  getEverReady: () => boolean
  getRetryEpoch: () => number
  isClosedOrOpening: () => boolean
  lastClose: () => SharedControlTypes.RemoteRuntimeSharedConnectionDiagnostics['lastClose']
  markSocketClosed: (close: NonNullable<SharedControlTypes.CloseSocketOptions['close']>) => void
  markError: (msg: string) => void
  clearReadinessTimer: () => void
  resetClosedFields: () => void
  open: () => void
  publishDiagnostics: () => void
}

export function closeOwnedSharedControlSocket(
  ctx: SharedControlLifecycleContext,
  error?: Error,
  options: SharedControlTypes.CloseSocketOptions = {}
): void {
  const notifyEndedStreams = socketClose.closeSharedControlSocket({
    reportClose: () => ctx.markSocketClosed(options.close ?? socketClose.LOCAL_CLOSE),
    environmentId: ctx.options.environmentId,
    state: ctx.getState(),
    pendingRequests: ctx.pendingRequests,
    subscriptions: ctx.subscriptions,
    readyWaiters: ctx.readyWaiters,
    lastClose: ctx.lastClose(),
    channel: ctx.getChannel(),
    error,
    preserveReadyWaitersAndPendingRequests: options.preserveReadyWaitersAndPendingRequests,
    clearReadinessTimer: ctx.clearReadinessTimer
  })
  ctx.resetClosedFields()
  notifyEndedStreams()
}

export function scheduleOwnedSharedControlRetry(ctx: SharedControlLifecycleContext): void {
  const gen = ctx.socketGeneration.peek()
  const epoch = ctx.getRetryEpoch()
  schedulePreparedControlRetry(ctx.options, {
    current: () =>
      ctx.socketGeneration.isCurrent(gen) &&
      epoch === ctx.getRetryEpoch() &&
      !ctx.isClosedOrOpening(),
    subscriptionCount: () => ctx.subscriptions.size,
    reconnect: ctx.reconnect,
    open: ctx.open,
    publish: ctx.publishDiagnostics
  })
}

export function handleOwnedSharedControlClosed(
  ctx: SharedControlLifecycleContext,
  refused: Parameters<SharedControlTypes.SharedControlSocketClosed>[0],
  gen: number,
  cause: Parameters<SharedControlTypes.SharedControlSocketClosed>[2]
): void {
  closeSharedControlAfterError({
    refused,
    socketGeneration: gen,
    generation: ctx.socketGeneration,
    onAuthenticationRejected: ctx.options.onAuthenticationRejected,
    everReady: ctx.getEverReady(),
    subscriptions: ctx.subscriptions,
    closeSocket: (err) =>
      closeOwnedSharedControlSocket(ctx, err, { close: { cause, errorCode: refused.code } }),
    markError: ctx.markError,
    isClosed: () => ctx.getState() === 'closed',
    retry: () => scheduleOwnedSharedControlRetry(ctx),
    publishDiagnostics: ctx.publishDiagnostics
  })
}
