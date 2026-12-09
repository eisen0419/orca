import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  CrossHostDelegateTaskSchema,
  type CrossHostDelegatePrepareResult,
  type CrossHostDelegateTaskInput
} from '../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import {
  discoverCrossHostClientAgents,
  resolveLocalMachineDisplayName
} from './cross-host-delegate-catalog'
import { runLocalDelegatedAgentTask } from './cross-host-delegate-runner'
import {
  discoverReachableClientIpv4Hosts,
  readLiveOrcaWebSocketPort,
  syncPairedClientEndpointInStore
} from './cross-host-pairing-endpoint-sync'

export {
  discoverReachableClientIpv4Hosts,
  readLiveOrcaWebSocketPort,
  syncPairedClientEndpointInStore
}

const MAX_JSON_BODY_BYTES = 512 * 1024

const DelegateHttpPayloadSchema = z.union([
  CrossHostDelegateTaskSchema,
  z.object({
    tasks: z.array(CrossHostDelegateTaskSchema).min(1).max(8)
  })
])

function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false
  }
  const supplied = Buffer.from(authHeader.slice('Bearer '.length).trim(), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (supplied.length !== expected.length) {
    return false
  }
  return timingSafeEqual(supplied, expected)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    total += buf.byteLength
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request payload exceeds maximum allowed size')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? (JSON.parse(raw) as unknown) : {}
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  res.end(payload)
}

export class CrossHostDelegateServer {
  private server: Server | null = null
  private listeningPort: number | null = null
  private startPromise: Promise<number> | null = null
  private readonly token = randomBytes(32).toString('hex')
  private lastWorktreePath: string | null = null
  private lastMachineName: string | null = null

  getToken(): string {
    return this.token
  }

  setDefaultContext(input: { worktreePath?: string | null; machineName?: string | null }): void {
    if (input.worktreePath) {
      this.lastWorktreePath = input.worktreePath
    }
    if (input.machineName) {
      this.lastMachineName = input.machineName
    }
  }

  async ensureStarted(): Promise<number> {
    if (this.listeningPort !== null && this.server?.listening) {
      return this.listeningPort
    }
    if (this.startPromise) {
      return await this.startPromise
    }
    this.startPromise = new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      srv.once('error', (error) => {
        this.startPromise = null
        rejectPort(error)
      })
      srv.listen(0, '0.0.0.0', () => {
        const address = srv.address()
        const port = typeof address === 'object' && address ? address.port : 0
        this.server = srv
        this.listeningPort = port
        this.startPromise = null
        resolvePort(port)
      })
      srv.unref()
    })
    return await this.startPromise
  }

  async stop(): Promise<void> {
    const current = this.server
    this.server = null
    this.listeningPort = null
    if (!current) {
      return
    }
    await new Promise<void>((resolveClose) => {
      current.close(() => resolveClose())
    })
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!verifyBearerToken(req.headers.authorization, this.token)) {
      writeJson(res, 401, { ok: false, error: 'Unauthorized delegate token' })
      return
    }
    const urlPath = (req.url ?? '/').split('?')[0]
    try {
      if (req.method === 'GET' && urlPath === '/v1/health') {
        writeJson(res, 200, {
          ok: true,
          machineName: resolveLocalMachineDisplayName(this.lastMachineName)
        })
        return
      }
      if (req.method === 'GET' && urlPath === '/v1/capabilities') {
        const agents = await discoverCrossHostClientAgents()
        writeJson(res, 200, {
          ok: true,
          machineName: resolveLocalMachineDisplayName(this.lastMachineName),
          defaultWorktreePath: this.lastWorktreePath,
          agents
        })
        return
      }
      if (req.method === 'POST' && urlPath === '/v1/delegate') {
        const rawBody = await readJsonBody(req)
        const parsed = DelegateHttpPayloadSchema.safeParse(rawBody)
        if (!parsed.success) {
          writeJson(res, 400, { ok: false, error: parsed.error.message })
          return
        }
        const runOne = async (task: CrossHostDelegateTaskInput) =>
          await runLocalDelegatedAgentTask(task, {
            defaultWorktreePath: this.lastWorktreePath,
            machineName: this.lastMachineName
          })

        if ('tasks' in parsed.data) {
          const results = await Promise.all(
            parsed.data.tasks.map(async (task) => {
              try {
                const result = await runOne(task)
                return { ok: true as const, result }
              } catch (error) {
                return {
                  ok: false as const,
                  agent: task.agent,
                  model: task.model ?? null,
                  error: error instanceof Error ? error.message : 'Delegate execution failed'
                }
              }
            })
          )
          writeJson(res, 200, { ok: true, results })
          return
        }

        const result = await runOne(parsed.data)
        writeJson(res, 200, { ok: true, result })
        return
      }
      writeJson(res, 404, { ok: false, error: 'Unknown delegate endpoint' })
    } catch (error) {
      writeJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : 'Internal delegate error'
      })
    }
  }
}

let sharedDelegateServer: CrossHostDelegateServer | null = null

export function getSharedCrossHostDelegateServer(): CrossHostDelegateServer {
  if (!sharedDelegateServer) {
    sharedDelegateServer = new CrossHostDelegateServer()
  }
  return sharedDelegateServer
}

export async function prepareCrossHostClientDelegation(input: {
  userDataPath: string
  machineName: string | null | undefined
  runtimeId: string | null | undefined
  localWorktreePath: string | null
}): Promise<CrossHostDelegatePrepareResult> {
  const server = getSharedCrossHostDelegateServer()
  const machineName = resolveLocalMachineDisplayName(input.machineName)
  server.setDefaultContext({
    worktreePath: input.localWorktreePath,
    machineName
  })
  const [delegatePort, orcaWsPort, agents] = await Promise.all([
    server.ensureStarted(),
    readLiveOrcaWebSocketPort(input.userDataPath),
    discoverCrossHostClientAgents()
  ])
  const hosts = discoverReachableClientIpv4Hosts()
  const nonLoopbackHosts = hosts.filter((ip) => ip !== '127.0.0.1')
  const advertisedHosts = nonLoopbackHosts.length > 0 ? nonLoopbackHosts : hosts

  return {
    machineName,
    runtimeId: input.runtimeId ?? null,
    localWorktreePath: input.localWorktreePath,
    orcaWsPort,
    orcaWsEndpoints:
      orcaWsPort !== null ? advertisedHosts.map((ip) => `ws://${ip}:${orcaWsPort}`) : [],
    delegateEndpoints: advertisedHosts.map((ip) => `http://${ip}:${delegatePort}`),
    delegateToken: server.getToken(),
    agents
  }
}
