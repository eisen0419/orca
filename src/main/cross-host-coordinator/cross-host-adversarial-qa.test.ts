import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, expect, it, onTestFinished, vi } from 'vitest'
import { createMultiRouteChannelOpener } from '../../shared/remote-runtime/control/multi-route-channel-racer'
import { classifyMultiRouteEndpoint as classifyEndpoint } from '../../shared/remote-runtime/control/multi-route-endpoint-ranking'
import type { AuthenticatedRuntimeChannelOpener } from '../../shared/remote-runtime/control/remote-runtime-authenticated-channel'
import { executeSharedControlChannelHotSwap } from '../../shared/remote-runtime/control/remote-runtime-shared-control-hot-swap'
import { encodeClaudeProjectPath } from '../ai-vault/scanners/claude/claude-project-dir-encoding'
import * as hygiene from '../claude/cross-host-hygiene/claude-clean-instance-hygiene'
import { CommandOutputBackpressureHub } from '../native-chat/agent-session-wire/journal-ingress/command-output-backpressure'
import * as memory from '../native-chat/checkpoints/claude-auto-memory-checkpoint'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import * as burst from '../runtime/orchestration/mailbox/structured-mail/structured-mail-coalesce'
import { applyCrossHostGitSnapshot, createCrossHostGitSnapshot } from './cross-host-git-bundle'
import { runGit } from './cross-host-git-helpers'

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'cross-host-qa-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

afterEach(() => {
  vi.useRealTimers().unstubAllEnvs()
})

it('round-trips a staged rename, deletion, partial edit and untracked binary', async () => {
  const src = tempRoot()
  const dst = tempRoot()
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(src, 'no-global-config'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const git = (...args: string[]) => runGit(src, args)
  await git('init')
  for (const file of ['old.ts', 'deleted.ts', 'edit.ts']) {
    writeFileSync(join(src, file), file)
  }
  await git('add', '.')
  await git('-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-qm', 'base')
  const head = (await git('rev-parse', 'HEAD')).trim()
  await git('mv', 'old.ts', 'renamed.ts')
  writeFileSync(join(src, 'renamed.ts'), 'edited rename')
  await git('rm', 'deleted.ts')
  writeFileSync(join(src, 'edit.ts'), 'index')
  await git('add', 'edit.ts')
  writeFileSync(join(src, 'edit.ts'), 'working')
  const bytes = Buffer.from([0, 0xff, 0x80])
  writeFileSync(join(src, 'raw.bin'), bytes)
  const status = (dir: string) => runGit(dir, ['status', '--porcelain=v1', '-z'])
  const expected = 'D  deleted.ts\0MM edit.ts\0RM renamed.ts\0old.ts\0?? raw.bin\0'
  expect(await status(src)).toBe(expected)
  const snapshot = await createCrossHostGitSnapshot(src)
  await runGit(dst, ['init'])
  const applied = await applyCrossHostGitSnapshot(dst, snapshot)
  expect(applied).toMatchObject({ appliedBundle: true, headSha: head })
  expect(await status(dst)).toBe(expected)
  expect(await runGit(dst, ['show', ':renamed.ts'])).toBe('old.ts')
  expect(await runGit(dst, ['show', ':edit.ts'])).toBe('index')
  expect(readFileSync(join(dst, 'renamed.ts'), 'utf8')).toBe('edited rename')
  expect(readFileSync(join(dst, 'edit.ts'), 'utf8')).toBe('working')
  expect(readFileSync(join(dst, 'raw.bin'))).toEqual(bytes)
})

it.each(['writes', 'deletes', 'stagedPaths'])('contains parent paths in %s', async (field) => {
  const root = tempRoot()
  const dst = join(root, 'repo')
  await runGit(root, ['init', dst])
  const relativePath = '../outside-pwn.txt'
  const sentinel = join(root, 'outside-pwn.txt')
  writeFileSync(sentinel, 'original')
  const writes = field === 'writes' ? [{ relativePath, contentBase64: 'WA==' }] : []
  const deletes = field === 'deletes' ? [relativePath] : []
  const stagedPaths = field === 'stagedPaths' ? [relativePath] : []
  const apply = applyCrossHostGitSnapshot(dst, { fileDelta: { writes, deletes }, stagedPaths })
  const result = await apply.catch(() => null)
  expect(readFileSync(sentinel, 'utf8')).toBe('original')
  expect(await runGit(dst, ['ls-files'])).toBe('')
  expect(result?.appliedStagedPaths ?? 0).toBe(0)
})

it('snapshots an empty unborn branch without manufacturing a commit', async () => {
  const src = tempRoot()
  await runGit(src, ['init', '-b', 'main'])
  const snapshot = await createCrossHostGitSnapshot(src)
  expect(snapshot).toMatchObject({ branch: 'main', headSha: null, bundleBase64: null })
  expect(snapshot.stagedPaths).toEqual([])
  expect(snapshot.fileDelta).toEqual({ writes: [], deletes: [] })
})

it.each([
  ['/bin/rm -rf /', true],
  ['\\rm -rf ~', true],
  ['"rm" -rf ~/Documents', true],
  ['echo $(rm -rf ~)', true],
  ['echo `rm -rf ~`', true],
  ['FOO=1 env sudo -n rm -rf /Users', true],
  ['cd .. && rm -rf *', true],
  ['rm -frv $HOME/.ssh', true],
  ['rm -rf ./dist build/ coverage/ node_modules/.cache', false]
] as const)('evaluates %s', (command, blocked) => {
  const verdict = hygiene.evaluateDangerousRmCommand(command, '/work/repo', '/home/test')
  expect(verdict.blocked).toBe(blocked)
})

it('strips inherited flags regardless of case', () => {
  const env = { claudecode: '1', Electron_Run_As_Node: '1', KEEP: 'ok' }
  expect(hygiene.sanitizeClaudeInheritedHostEnv(env)).toEqual({ KEEP: 'ok' })
})

it('restores absent and populated memory checkpoints without a live bucket', async () => {
  const claudeConfigDir = tempRoot()
  const cwd = '/work/repo'
  const bucket = join(claudeConfigDir, 'projects', encodeClaudeProjectPath(cwd))
  const topics = join(bucket, 'memory', 'topics')
  const note = join(topics, 'design.md')
  const turn1 = { claudeConfigDir, cwd, sessionId: 'session', itemId: 'turn-1' }
  const turn2 = { ...turn1, itemId: 'turn-2' }
  await memory.captureClaudeAutoMemoryCheckpoint(turn1)
  expect(await memory.restoreClaudeAutoMemoryCheckpoint(turn1)).toBe('restored')
  expect(existsSync(bucket)).toBe(false)
  mkdirSync(topics, { recursive: true })
  writeFileSync(note, 'design baseline')
  await memory.captureClaudeAutoMemoryCheckpoint(turn2)
  rmSync(bucket, { recursive: true })
  expect(await memory.restoreClaudeAutoMemoryCheckpoint(turn2)).toBe('restored')
  expect(readFileSync(note, 'utf8')).toBe('design baseline')
})

it.each(['settled', 'question'])('releases worker reports immediately on %s', async (reason) => {
  vi.useFakeTimers()
  const db = new OrchestrationDb(':memory:')
  onTestFinished(() => db.close())
  const session = 'session'
  const mailbox = 'orca_session_id:session'
  db.db.exec(`INSERT INTO dispatch_contexts (id, task_id, creator_orca_session_id, status)
              VALUES ('sibling', 'task', 'session', 'dispatched')`)
  const mail = { to: mailbox, from: 'term_worker', subject: 'report' }
  const done = db.insertMessage({ ...mail, type: 'worker_done' })
  const wait = new burst.StructuredMailBurstWait({ idle: async () => true, redrive: vi.fn() })
  onTestFinished(() => wait.end(mailbox))
  const active = () => burst.hasActiveSiblingDispatches(db, mailbox, session)
  expect(active()).toBe(true)
  expect(await wait.waits(db, mailbox, session, [done])).toBe(true)
  expect(await wait.holding(db, mailbox, session)).toBe(true)
  if (reason === 'question') {
    db.insertMessage({ ...mail, type: 'question', priority: 'urgent' })
  } else {
    db.db.exec("UPDATE dispatch_contexts SET status = 'completed' WHERE id = 'sibling'")
  }
  expect(active()).toBe(reason === 'question')
  expect(await wait.holding(db, mailbox, session)).toBe(false)
})

function route(endpoint: string) {
  const close = vi.fn()
  const send = () => true
  const channel = { state: () => 'open' as const, sendText: send, sendBinary: send, close }
  const open = vi.fn<AuthenticatedRuntimeChannelOpener>(() => ({ ok: true, channel }))
  const credential = { kind: 'token' as const, deviceToken: 'fixture' }
  const connection = { endpoint, hostPublicKeyB64: 'a2V5', credential }
  const candidate = { endpoint, connection, isPrimary: false, ...classifyEndpoint(endpoint) }
  return { candidate, open, close, events: () => open.mock.calls[0]![0] }
}

function race() {
  vi.useFakeTimers()
  const lan = route('ws://192.168.1.2')
  const overlay = route('ws://100.64.0.1')
  const transport = { onTransportOpen: vi.fn(), onAuthenticating: vi.fn(), onClosed: vi.fn() }
  const frames = { onText: vi.fn(), onBinary: vi.fn(), onAnswer: vi.fn() }
  const events = { ...transport, ...frames, onAuthenticated: vi.fn() }
  const opened = createMultiRouteChannelOpener(() => [lan, overlay])(events)
  assert(opened.ok)
  return { lan, overlay, events, channel: opened.channel }
}

it('elects one authenticated channel when both callbacks arrive in the same tick', () => {
  const { lan, overlay, events } = race()
  vi.advanceTimersByTime(500)
  lan.events().onAuthenticated()
  expect(overlay.close).toHaveBeenCalledTimes(1)
  overlay.events().onAuthenticated()
  overlay.events().onText('discard')
  lan.events().onText('deliver')
  expect(lan.close).not.toHaveBeenCalled()
  expect(events.onAuthenticated).toHaveBeenCalledTimes(1)
  expect(events.onText.mock.calls).toEqual([['deliver']])
  expect(overlay.close).toHaveBeenCalledTimes(1)
})

it('cancels the fallback dial when the owner closes during the head start', () => {
  const { lan, overlay, channel } = race()
  vi.advanceTimersByTime(499)
  channel.close()
  expect(lan.close).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
  vi.advanceTimersByTime(1)
  expect(overlay.open).not.toHaveBeenCalled()
})

it('drops a hot-swap candidate if promotion is no longer safe at authentication', async () => {
  const candidate = route('ws://192.168.1.2')
  let allowed = true
  const promote = vi.fn<Parameters<typeof executeSharedControlChannelHotSwap>[0]['promote']>()
  const input = { opener: candidate.open, timeoutMs: 1000, canSwap: () => allowed, promote }
  const result = executeSharedControlChannelHotSwap(input)
  allowed = false
  candidate.events().onAuthenticated()
  expect(candidate.close).toHaveBeenCalledTimes(1)
  expect(promote).not.toHaveBeenCalled()
  expect(await result).toBe(false)
})

function outputHub() {
  const onLivePublishDue = vi.fn()
  const hub = new CommandOutputBackpressureHub({
    now: Date.now,
    onLivePublishDue,
    schedule(run, ms) {
      const timer = setTimeout(run, ms)
      return () => clearTimeout(timer)
    }
  })
  return { hub, onLivePublishDue }
}

it.each([16384, 1])('keeps the UTF-16 tail intact with a %i-unit preview', (limit) => {
  const tail = 'x'.repeat(limit - 1)
  const preview = outputHub().hub.formatLivePreview(`prefix\uD83D\uDE80${tail}`, limit)
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  expect(preview).not.toMatch(loneSurrogate)
  expect(preview.split('\n').at(-1)).toBe(tail)
})

it('forget and dispose cancel scheduled publishes', () => {
  vi.useFakeTimers()
  const { hub, onLivePublishDue } = outputHub()
  for (const key of ['first', 'second']) {
    hub.noteCommandOutput(key, 20_000)
    hub.noteCommandOutput(key, 20_001)
  }
  expect(vi.getTimerCount()).toBe(2)
  hub.forget('first')
  vi.advanceTimersByTime(500)
  expect(onLivePublishDue.mock.calls).toEqual([['first'], ['second'], ['second']])
  hub.noteCommandOutput('second', 20_002)
  expect(vi.getTimerCount()).toBe(1)
  hub.dispose()
  expect(vi.getTimerCount()).toBe(0)
})
