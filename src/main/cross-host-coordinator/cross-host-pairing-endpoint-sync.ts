import { readFile, rename, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type {
  CrossHostPairingSyncClientEndpointInput,
  CrossHostPairingSyncClientEndpointResult
} from '../../shared/rpc-contract/cross-host/cross-host-delegate-params'

function rankIpv4Address(ip: string): number | null {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return null
  }
  const [a, b] = parts
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) {
    return 0
  }
  if (a === 192 && b === 168) {
    return 1
  }
  if (a === 10) {
    return 2
  }
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) {
    return 3
  }
  if (a === 127) {
    return 9
  }
  return null
}

export function discoverReachableClientIpv4Hosts(
  ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()
): string[] {
  const candidates: { ip: string; rank: number }[] = []
  const seen = new Set<string>()
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || !entry.address || seen.has(entry.address)) {
        continue
      }
      const rank = rankIpv4Address(entry.address)
      if (rank === null) {
        continue
      }
      seen.add(entry.address)
      candidates.push({ ip: entry.address, rank })
    }
  }
  candidates.sort((left, right) => left.rank - right.rank || left.ip.localeCompare(right.ip))
  if (!seen.has('127.0.0.1')) {
    candidates.push({ ip: '127.0.0.1', rank: 9 })
  }
  return candidates.map((item) => item.ip)
}

export async function readLiveOrcaWebSocketPort(userDataPath: string): Promise<number | null> {
  const runtimeRaw = await readFile(join(userDataPath, 'orca-runtime.json'), 'utf8').catch(() => '')
  if (runtimeRaw) {
    try {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: optional transports array is guarded below.
      const parsed = JSON.parse(runtimeRaw) as {
        transports?: readonly { kind?: string; endpoint?: string }[]
      }
      for (const transport of parsed.transports ?? []) {
        if (transport.kind === 'websocket' && typeof transport.endpoint === 'string') {
          const url = new URL(transport.endpoint)
          const port = Number.parseInt(url.port, 10)
          if (Number.isInteger(port) && port > 0 && port <= 65_535) {
            return port
          }
        }
      }
    } catch {
      // Fall back to mobile-ws-fallback-port.json below.
    }
  }
  const fallbackRaw = await readFile(
    join(userDataPath, 'mobile-ws-fallback-port.json'),
    'utf8'
  ).catch(() => '')
  if (fallbackRaw) {
    try {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: numeric port is checked via Number.isInteger.
      const parsed = JSON.parse(fallbackRaw) as { port?: number }
      if (
        typeof parsed.port === 'number' &&
        Number.isInteger(parsed.port) &&
        parsed.port > 0 &&
        parsed.port <= 65_535
      ) {
        return parsed.port
      }
    } catch {
      // Ignore malformed fallback file.
    }
  }
  return null
}

type StoredEnvironmentFile = {
  version?: number
  environments?: {
    id?: string
    name?: string
    runtimeId?: string
    updatedAt?: number
    endpoints?: {
      id?: string
      kind?: string
      endpoint?: string
      [key: string]: unknown
    }[]
    [key: string]: unknown
  }[]
  [key: string]: unknown
}

/**
 * Self-heals stale client WebSocket ports (e.g. 6768 -> 6770 fallback port) inside
 * `orca-environments.json` while preserving existing E2EE keys and device tokens.
 */
export async function syncPairedClientEndpointInStore(
  userDataPath: string,
  input: CrossHostPairingSyncClientEndpointInput
): Promise<CrossHostPairingSyncClientEndpointResult> {
  const storePath = join(userDataPath, 'orca-environments.json')
  const raw = await readFile(storePath, 'utf8').catch(() => '')
  if (!raw) {
    return { updatedCount: 0 }
  }
  let parsed: StoredEnvironmentFile
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fields are guarded below before mutation.
    parsed = JSON.parse(raw) as StoredEnvironmentFile
  } catch {
    return { updatedCount: 0 }
  }
  if (!Array.isArray(parsed.environments) || parsed.environments.length === 0) {
    return { updatedCount: 0 }
  }

  const portByHost = new Map<string, { port: string; scheme: string }>()
  for (const rawUrl of input.wsEndpoints) {
    try {
      const url = new URL(rawUrl)
      if ((url.protocol === 'ws:' || url.protocol === 'wss:') && url.hostname && url.port) {
        portByHost.set(url.hostname.toLowerCase(), { port: url.port, scheme: url.protocol })
      }
    } catch {
      // Skip invalid URL entries.
    }
  }
  if (portByHost.size === 0) {
    return { updatedCount: 0 }
  }

  let updatedCount = 0
  for (const env of parsed.environments) {
    if (!Array.isArray(env.endpoints)) {
      continue
    }
    let envChanged = false
    for (const ep of env.endpoints) {
      if (ep.kind !== 'websocket' || typeof ep.endpoint !== 'string') {
        continue
      }
      try {
        const currentUrl = new URL(ep.endpoint)
        const replacement = portByHost.get(currentUrl.hostname.toLowerCase())
        if (replacement && currentUrl.port !== replacement.port) {
          currentUrl.port = replacement.port
          currentUrl.protocol = replacement.scheme
          ep.endpoint = currentUrl.toString().replace(/\/$/, '')
          envChanged = true
          updatedCount += 1
        }
      } catch {
        // Leave non-URL endpoint strings untouched.
      }
    }
    if (envChanged) {
      env.updatedAt = Date.now()
      if (input.clientRuntimeId) {
        env.runtimeId = input.clientRuntimeId
      }
    }
  }

  if (updatedCount > 0) {
    const tmpPath = `${storePath}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 })
    await rename(tmpPath, storePath)
  }
  return { updatedCount }
}
