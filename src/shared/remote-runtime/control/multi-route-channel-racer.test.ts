import { afterEach, describe, expect, it, vi } from 'vitest'
import { runtimeRelayEndpoint } from '../pairing/runtime-relay-endpoint'
import { RemoteRuntimeClientError } from '../remote-runtime-client-error'
import type {
  AuthenticatedRuntimeChannel,
  AuthenticatedRuntimeChannelEvents
} from './remote-runtime-authenticated-channel'
import {
  buildRankedCandidateConnections,
  classifyMultiRouteEndpoint,
  MultiRouteRank
} from './multi-route-endpoint-ranking'
import {
  createMultiRouteChannelOpener,
  MULTI_ROUTE_LAN_HEAD_START_MS,
  type MultiRouteCandidateOpener
} from './multi-route-channel-racer'
import { executeSharedControlChannelHotSwap } from './remote-runtime-shared-control-hot-swap'

afterEach(() => {
  vi.useRealTimers()
})

function fakeCandidate(endpoint: string, isPrimary = false) {
  const classified = classifyMultiRouteEndpoint(endpoint)
  return {
    connection: {
      endpoint,
      hostPublicKeyB64: 'cHViLWtleQ==',
      credential: { kind: 'token' as const, deviceToken: 'tok' }
    },
    endpoint,
    ...classified,
    isPrimary
  }
}

describe('multi-route endpoint ranking, 500ms LAN head-start racer, and seamless channel hot-swap', () => {
  it('ranks endpoints strictly as loopback < lan < tailscale < public < relay and respects ssh-tunnel dependency', () => {
    const primary = {
      endpoint: 'ws://100.85.165.196:6768',
      hostPublicKeyB64: 'cHViLWtleQ==',
      credential: { kind: 'token' as const, deviceToken: 'tok' }
    }
    const relayUrl = runtimeRelayEndpoint({
      v: 1,
      directorUrl: 'https://director.relay.orca.build',
      cellUrl: 'wss://cell-1.relay.orca.build',
      assignmentEpoch: 1,
      relayHostId: 'host-1',
      inviteToken: 'inv-token-1234567890',
      e2eeFraming: 2,
      inviteExpiresAt: 9_999_999_999_999
    })
    const ranked = buildRankedCandidateConnections(primary, [
      relayUrl,
      'ws://192.168.2.50:6768',
      'ws://127.0.0.1:6768',
      'wss://remote.example.com:6768'
    ])
    expect(ranked.map((r) => r.tier)).toEqual(['loopback', 'lan', 'tailscale', 'public', 'relay'])
    expect(ranked[1]?.rank).toBe(MultiRouteRank.LAN)
    expect(ranked[1]?.requiresZeroCredentialPreflight).toBe(true)
    expect(ranked[0]?.requiresZeroCredentialPreflight).toBe(false)

    const tunneled = buildRankedCandidateConnections(primary, ['ws://192.168.2.50:6768'], {
      connectionDependency: 'ssh-tunnel'
    })
    expect(tunneled).toHaveLength(1)
  })

  it('gives LAN a 500ms head start before dialing Tailscale, closes losers once a route authenticates, and falls back immediately on fast LAN failure', () => {
    vi.useFakeTimers()
    const dialed: string[] = []
    const closed: string[] = []
    const hooks = new Map<string, AuthenticatedRuntimeChannelEvents>()

    const makeOpener = (endpoint: string): MultiRouteCandidateOpener => ({
      candidate: fakeCandidate(endpoint, endpoint.includes('100.85')),
      open: (events) => {
        dialed.push(endpoint)
        hooks.set(endpoint, events)
        const ch: AuthenticatedRuntimeChannel = {
          state: () => 'open',
          sendText: () => true,
          sendBinary: () => true,
          close: () => {
            closed.push(endpoint)
          }
        }
        return { ok: true, channel: ch }
      }
    })

    let winnerEndpoint = ''
    const opener = createMultiRouteChannelOpener(
      () => [makeOpener('ws://192.168.2.50:6768'), makeOpener('ws://100.85.165.196:6768')],
      {
        onWinner: (winner) => {
          winnerEndpoint = winner.endpoint
        }
      }
    )

    let authenticatedCount = 0
    const opened = opener({
      onTransportOpen: () => {},
      onAuthenticating: () => {},
      onAuthenticated: () => {
        authenticatedCount += 1
      },
      onText: () => {},
      onBinary: () => {},
      onAnswer: () => {},
      onClosed: () => {}
    })
    expect(opened.ok).toBe(true)
    // At t = 0ms, ONLY LAN is dialed; Tailscale waits behind the 500ms head start
    expect(dialed).toEqual(['ws://192.168.2.50:6768'])

    vi.advanceTimersByTime(MULTI_ROUTE_LAN_HEAD_START_MS)
    expect(dialed).toEqual(['ws://192.168.2.50:6768', 'ws://100.85.165.196:6768'])

    // Tailscale authenticates first while LAN hangs -> LAN loser channel is closed immediately
    hooks.get('ws://100.85.165.196:6768')?.onAuthenticated()
    expect(authenticatedCount).toBe(1)
    expect(winnerEndpoint).toBe('ws://100.85.165.196:6768')
    expect(closed).toEqual(['ws://192.168.2.50:6768'])

    // Now test immediate <500ms fallback when LAN fails with ECONNREFUSED at t = 5ms
    dialed.length = 0
    hooks.clear()
    opener({
      onTransportOpen: () => {},
      onAuthenticating: () => {},
      onAuthenticated: () => {},
      onText: () => {},
      onBinary: () => {},
      onAnswer: () => {},
      onClosed: () => {}
    })
    expect(dialed).toEqual(['ws://192.168.2.50:6768'])
    hooks
      .get('ws://192.168.2.50:6768')
      ?.onClosed(
        new RemoteRuntimeClientError('remote_runtime_unavailable', 'ECONNREFUSED'),
        'socket_error'
      )
    // Tailscale dials at once without waiting 500ms!
    expect(dialed).toEqual(['ws://192.168.2.50:6768', 'ws://100.85.165.196:6768'])
  })

  it('hot-swaps an authenticated faster LAN channel seamlessly and forwards subsequent frames without dropping state', async () => {
    const received: string[] = []
    let promotedChannel: AuthenticatedRuntimeChannel | null = null
    const swapped = await executeSharedControlChannelHotSwap({
      timeoutMs: 1_000,
      canSwap: () => true,
      opener: (events) => {
        const ch: AuthenticatedRuntimeChannel = {
          state: () => 'open',
          sendText: () => true,
          sendBinary: () => true,
          close: () => {}
        }
        queueMicrotask(() => {
          events.onAuthenticated()
          events.onText('{"id":"1","ok":true}')
        })
        return { ok: true, channel: ch }
      },
      promote: (candidate) => {
        promotedChannel = candidate
        return {
          onTransportOpen: () => {},
          onAuthenticating: () => {},
          onAuthenticated: () => {},
          onText: (text) => received.push(text),
          onBinary: () => {},
          onAnswer: () => {},
          onClosed: () => {}
        }
      }
    })
    expect(swapped).toBe(true)
    expect(promotedChannel).not.toBeNull()
    expect(received).toEqual(['{"id":"1","ok":true}'])
  })
})
