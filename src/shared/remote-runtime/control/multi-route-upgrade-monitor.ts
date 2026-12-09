import type { PairedRuntimeConnection } from '../pairing/paired-runtime-connection'
import { RUNTIME_BINARY_CHANNELS_CAPABILITY } from '../protocol/runtime-binary-channel'
import { remoteRuntimeClientCapabilities } from '../remote-runtime-client-capabilities'
import type { RemoteRuntimeSocketLivenessOptions } from '../remote-runtime-socket-liveness'
import { directRuntimeChannelOpener } from './remote-runtime-direct-authenticated-channel'
import type { RemoteRuntimeSharedControlConnection } from './remote-runtime-shared-control-connection'
import {
  buildRankedCandidateConnections,
  clearDiscoveredDirectEndpoints,
  getActiveMultiRoute,
  getDiscoveredDirectEndpoints,
  MultiRouteRank,
  noteActiveMultiRoute,
  noteDiscoveredDirectEndpoints,
  type RankedCandidateConnection
} from './multi-route-endpoint-ranking'

export const MULTI_ROUTE_UPGRADE_CHECK_INTERVAL_MS = 60_000
export const MULTI_ROUTE_UPGRADE_PREFLIGHT_TIMEOUT_MS = 4_000

export class MultiRouteUpgradeMonitor {
  private timer: ReturnType<typeof setInterval> | null = null
  private checking = false

  constructor(
    private readonly deps: {
      environmentId: string
      connection: RemoteRuntimeSharedControlConnection
      getActiveRank: () => number | undefined
      getBetterCandidates: () => readonly RankedCandidateConnection[]
      clientCapabilities: () => readonly string[]
      liveness?: RemoteRuntimeSocketLivenessOptions
      intervalMs?: number
      preflightTimeoutMs?: number
      onPromoted?: (winner: RankedCandidateConnection) => void
    }
  ) {}

  start(): void {
    if (this.timer !== null) {
      return
    }
    const intervalMs = this.deps.intervalMs ?? MULTI_ROUTE_UPGRADE_CHECK_INTERVAL_MS
    this.timer = setInterval(() => {
      void this.checkBetterRoutes()
    }, intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async checkBetterRoutes(): Promise<boolean> {
    if (this.checking) {
      return false
    }
    const activeRank = this.deps.getActiveRank()
    if (activeRank === undefined || activeRank <= MultiRouteRank.LAN) {
      return false
    }
    const candidates = this.deps
      .getBetterCandidates()
      .filter((candidate) => candidate.rank < activeRank && candidate.rank <= MultiRouteRank.LAN)
    if (candidates.length === 0) {
      return false
    }
    this.checking = true
    try {
      const capabilities = this.deps.clientCapabilities()
      const timeoutMs = this.deps.preflightTimeoutMs ?? MULTI_ROUTE_UPGRADE_PREFLIGHT_TIMEOUT_MS
      for (const candidate of candidates) {
        const opener = directRuntimeChannelOpener(candidate.connection, {
          clientCapabilities: capabilities,
          liveness: this.deps.liveness,
          connectTimeoutMs: timeoutMs,
          probeV2: candidate.requiresZeroCredentialPreflight
        })
        const swapped = await this.deps.connection.tryHotSwapBetterChannel(opener, timeoutMs)
        if (swapped) {
          noteActiveMultiRoute(this.deps.environmentId, candidate)
          this.deps.onPromoted?.(candidate)
          return true
        }
      }
      return false
    } finally {
      this.checking = false
    }
  }
}

const upgradeMonitors = new Map<string, MultiRouteUpgradeMonitor>()

export function startEnvironmentUpgradeMonitor(
  environmentId: string,
  pairedConnection: PairedRuntimeConnection,
  connection: RemoteRuntimeSharedControlConnection,
  clientCapabilities: readonly string[],
  binaryChannelsEnabled?: () => boolean
): void {
  upgradeMonitors.get(environmentId)?.stop()
  const monitor = new MultiRouteUpgradeMonitor({
    environmentId,
    connection,
    getActiveRank: () => getActiveMultiRoute(environmentId)?.rank,
    getBetterCandidates: () =>
      buildRankedCandidateConnections(
        pairedConnection,
        getDiscoveredDirectEndpoints(environmentId)
      ),
    clientCapabilities: () =>
      remoteRuntimeClientCapabilities([
        ...clientCapabilities,
        ...(binaryChannelsEnabled?.() ? [RUNTIME_BINARY_CHANNELS_CAPABILITY] : [])
      ])
  })
  upgradeMonitors.set(environmentId, monitor)
  monitor.start()
}

export function stopEnvironmentUpgradeMonitor(environmentId: string): void {
  upgradeMonitors.get(environmentId)?.stop()
  upgradeMonitors.delete(environmentId)
  clearDiscoveredDirectEndpoints(environmentId)
}

export function refreshDiscoveredDirectEndpoints(
  environmentId: string,
  connection: RemoteRuntimeSharedControlConnection
): void {
  void connection
    .request<{ endpoints?: readonly string[] }>('pairing.getDirectEndpoints', {}, 4_000)
    .then((res) => {
      if (res.ok && Array.isArray(res.result?.endpoints)) {
        noteDiscoveredDirectEndpoints(environmentId, res.result.endpoints)
      }
    })
    .catch(() => undefined)
}
