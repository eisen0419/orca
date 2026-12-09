import type { PairedRuntimeConnection } from '../pairing/paired-runtime-connection'
import { classifyRemotePairingHostname } from '../pairing/remote-pairing-address'
import { isRuntimeRelayEndpoint } from '../pairing/runtime-relay-endpoint'

export type MultiRouteTier = 'loopback' | 'lan' | 'tailscale' | 'public' | 'relay'

export const MultiRouteRank = {
  LOOPBACK: 0,
  LAN: 1,
  TAILSCALE: 2,
  PUBLIC: 3,
  RELAY: 4
} as const

export type MultiRouteClassification = {
  tier: MultiRouteTier
  rank: number
  /** Loopback and private RFC1918 LAN endpoints get the 500 ms head start before overlay/relay dials. */
  fastHeadStart: boolean
  requiresZeroCredentialPreflight: boolean
}

export type RankedCandidateConnection = {
  connection: PairedRuntimeConnection
  endpoint: string
  tier: MultiRouteTier
  rank: number
  fastHeadStart: boolean
  requiresZeroCredentialPreflight: boolean
  isPrimary: boolean
}

const discoveredEndpointsByEnvironmentId = new Map<string, string[]>()
const activeRouteByEnvironmentId = new Map<string, RankedCandidateConnection>()

export function normalizeCandidateEndpointUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  if (isRuntimeRelayEndpoint(trimmed)) {
    return trimmed
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      return null
    }
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export function classifyMultiRouteEndpoint(endpointUrl: string): MultiRouteClassification {
  if (isRuntimeRelayEndpoint(endpointUrl)) {
    return {
      tier: 'relay',
      rank: MultiRouteRank.RELAY,
      fastHeadStart: false,
      requiresZeroCredentialPreflight: false
    }
  }
  try {
    const parsed = new URL(endpointUrl)
    const hostClass = classifyRemotePairingHostname(parsed.hostname)
    if (hostClass === 'loopback') {
      return {
        tier: 'loopback',
        rank: MultiRouteRank.LOOPBACK,
        fastHeadStart: true,
        requiresZeroCredentialPreflight: false
      }
    }
    if (hostClass === 'lan') {
      return {
        tier: 'lan',
        rank: MultiRouteRank.LAN,
        fastHeadStart: true,
        requiresZeroCredentialPreflight: true
      }
    }
    if (hostClass === 'tailscale') {
      return {
        tier: 'tailscale',
        rank: MultiRouteRank.TAILSCALE,
        fastHeadStart: false,
        requiresZeroCredentialPreflight: true
      }
    }
    return {
      tier: 'public',
      rank: MultiRouteRank.PUBLIC,
      fastHeadStart: false,
      requiresZeroCredentialPreflight: true
    }
  } catch {
    return {
      tier: 'public',
      rank: MultiRouteRank.PUBLIC,
      fastHeadStart: false,
      requiresZeroCredentialPreflight: true
    }
  }
}

export function noteDiscoveredDirectEndpoints(
  environmentId: string,
  endpoints: readonly string[]
): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const raw of endpoints) {
    const clean = normalizeCandidateEndpointUrl(raw)
    if (!clean || isRuntimeRelayEndpoint(clean) || seen.has(clean)) {
      continue
    }
    seen.add(clean)
    normalized.push(clean)
    if (normalized.length >= 16) {
      break
    }
  }
  if (normalized.length > 0) {
    discoveredEndpointsByEnvironmentId.set(environmentId, normalized)
  } else {
    discoveredEndpointsByEnvironmentId.delete(environmentId)
  }
  return getDiscoveredDirectEndpoints(environmentId)
}

export function getDiscoveredDirectEndpoints(environmentId: string): string[] {
  return [...(discoveredEndpointsByEnvironmentId.get(environmentId) ?? [])]
}

export function clearDiscoveredDirectEndpoints(environmentId: string): void {
  discoveredEndpointsByEnvironmentId.delete(environmentId)
  activeRouteByEnvironmentId.delete(environmentId)
}

export function noteActiveMultiRoute(
  environmentId: string | undefined,
  winner: RankedCandidateConnection
): void {
  if (environmentId) {
    activeRouteByEnvironmentId.set(environmentId, winner)
  }
}

export function getActiveMultiRoute(environmentId: string): RankedCandidateConnection | undefined {
  return activeRouteByEnvironmentId.get(environmentId)
}

export function buildRankedCandidateConnections(
  primary: PairedRuntimeConnection,
  extraEndpoints: readonly string[] = [],
  options?: { connectionDependency?: 'ssh-tunnel' }
): RankedCandidateConnection[] {
  const normalizedPrimary = normalizeCandidateEndpointUrl(primary.endpoint) ?? primary.endpoint
  const primaryClass = classifyMultiRouteEndpoint(normalizedPrimary)
  const primaryCandidate: RankedCandidateConnection = {
    connection: { ...primary, endpoint: normalizedPrimary },
    endpoint: normalizedPrimary,
    ...primaryClass,
    isPrimary: true
  }
  if (options?.connectionDependency === 'ssh-tunnel' || primaryClass.tier === 'loopback') {
    return [primaryCandidate]
  }
  const seen = new Set<string>([normalizedPrimary])
  const candidates: RankedCandidateConnection[] = [primaryCandidate]
  for (const raw of extraEndpoints) {
    const clean = normalizeCandidateEndpointUrl(raw)
    if (!clean || seen.has(clean)) {
      continue
    }
    seen.add(clean)
    const classified = classifyMultiRouteEndpoint(clean)
    candidates.push({
      connection: { ...primary, endpoint: clean },
      endpoint: clean,
      ...classified,
      isPrimary: false
    })
  }
  return candidates.sort((left, right) => {
    if (left.rank !== right.rank) {
      return left.rank - right.rank
    }
    if (left.isPrimary !== right.isPrimary) {
      return left.isPrimary ? -1 : 1
    }
    return left.endpoint.localeCompare(right.endpoint)
  })
}
