import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { classifyRemotePairingHostname } from '../../shared/remote-runtime/pairing/remote-pairing-address'
import { encodeClaudeProjectPath } from '../ai-vault/scanners/claude/claude-project-dir-encoding'
import { buildClaudeChildProcessEnv } from '../claude/child-process/claude-child-process-environment'
import { evaluateDangerousRmCommand } from '../claude/cross-host-hygiene/claude-clean-instance-hygiene'
import { codexRunningStreamBody } from '../codex/structured/items/codex-streamed-item-body'
import { CommandOutputBackpressureHub } from '../native-chat/agent-session-wire/journal-ingress/command-output-backpressure'
import { StructuredAgentSessionLiveTextRows } from '../native-chat/agent-session-wire/journal-ingress/structured-agent-session-live-text-rows'
import {
  captureClaudeAutoMemoryCheckpoint,
  prepareClaudeAutoMemoryRollback,
  restoreClaudeAutoMemoryCheckpoint
} from '../native-chat/checkpoints/claude-auto-memory-checkpoint'
import { applyCrossHostGitSnapshot, createCrossHostGitSnapshot } from './cross-host-git-bundle'
import { runGit, sanitizeGitRemoteUrl } from './cross-host-git-helpers'

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cross-host-r2-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

it.each([
  ['rm -rf $(echo ~)', true],
  ['rm -rf "`echo /`"', true],
  ['time -p rm -rf ~', true],
  ['time (rm -rf ~)', true],
  ['time -p { rm -rf ~; }', true],
  ['time { echo ${HOME}; rm -rf ~; }', true],
  ['echo { && rm -rf ~', true],
  ['{ cd ..; rm -rf *; }', true],
  ['! rm -rf ~', true],
  ['/usr/bin/time -f "%e" -o /tmp/t nice -n 5 rm -rf /Users', true],
  ["rm '$HOME'", false],
  ["rm '*'", false],
  ["rm '~'", false],
  ['command -v rm', false]
] as const)('round-2 rm guard evaluates %s -> blocked=%s', (cmd, blocked) => {
  expect(evaluateDangerousRmCommand(cmd, '/work/repo', '/home/test').blocked).toBe(blocked)
})

it('strips ambient ANTHROPIC_BASE_URL and provider flags in buildClaudeChildProcessEnv for isolated homes', () => {
  const home = tempRoot()
  const isolated = join(home, 'orca-account-1')
  const inheritedEnv = {
    HOME: home,
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'https://leaked-host-proxy.invalid',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDECODE: '1'
  }
  const scrubbed = buildClaudeChildProcessEnv({ CLAUDE_CONFIG_DIR: isolated }, { inheritedEnv })
  expect(scrubbed.CLAUDE_CONFIG_DIR).toBe(isolated)
  expect(scrubbed.ANTHROPIC_BASE_URL).toBeUndefined()
  expect(scrubbed.CLAUDE_CODE_USE_BEDROCK).toBeUndefined()
  expect(scrubbed.CLAUDECODE).toBeUndefined()

  const explicit = buildClaudeChildProcessEnv(
    { CLAUDE_CONFIG_DIR: isolated, ANTHROPIC_BASE_URL: 'https://explicit.example' },
    { inheritedEnv }
  )
  expect(explicit.ANTHROPIC_BASE_URL).toBe('https://explicit.example')
})

it('purges AM/MM staged-then-modified secret files without leaking staged bytes or mutating real index', async () => {
  const src = tempRoot()
  const dst = tempRoot()
  await runGit(src, ['init'])
  writeFileSync(join(src, 'app.ts'), 'export const v = 1\n')
  await runGit(src, ['add', 'app.ts'])
  await runGit(src, ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'init'])

  writeFileSync(join(src, '.env.production'), 'SECRET=staged_v1\n')
  await runGit(src, ['add', '-f', '.env.production'])
  writeFileSync(join(src, '.env.production'), 'SECRET=worktree_v2\n')

  const beforeStatus = await runGit(src, ['status', '--porcelain=v1'])
  expect(beforeStatus).toContain('AM .env.production')

  const snap = await createCrossHostGitSnapshot(src)
  expect(snap.skippedSecrets).toContain('.env.production')
  expect(await runGit(src, ['status', '--porcelain=v1'])).toBe(beforeStatus)

  await runGit(dst, ['init'])
  await applyCrossHostGitSnapshot(dst, snap)
  expect(existsSync(join(dst, '.env.production'))).toBe(false)
  expect(await runGit(dst, ['ls-files'])).not.toContain('.env.production')
})

it('sanitizes HTTP credentials and query tokens while preserving SSH login usernames', () => {
  expect(sanitizeGitRemoteUrl('ssh://git@github.com:22/eisen0419/orca.git')).toBe(
    'ssh://git@github.com:22/eisen0419/orca.git'
  )
  expect(sanitizeGitRemoteUrl('git@github.com:eisen0419/orca.git')).toBe(
    'git@github.com:eisen0419/orca.git'
  )
  expect(
    sanitizeGitRemoteUrl('https://user:ghp_secret@github.com/eisen0419/orca.git?token=abc#frag')
  ).toBe('https://github.com/eisen0419/orca.git')
})

it('propagates deletion of previously synced untracked files and refuses symlink directory escapes', async () => {
  const src = tempRoot()
  const dst = tempRoot()
  const outside = tempRoot()
  await runGit(src, ['init'])
  writeFileSync(join(src, 'base.ts'), 'base')
  await runGit(src, ['add', 'base.ts'])
  await runGit(src, ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'base'])
  writeFileSync(join(src, 'scratch-untracked.ts'), 'draft')

  const snap1 = await createCrossHostGitSnapshot(src)
  await runGit(dst, ['init'])
  await applyCrossHostGitSnapshot(dst, snap1)
  expect(existsSync(join(dst, 'scratch-untracked.ts'))).toBe(true)

  rmSync(join(src, 'scratch-untracked.ts'))
  const snap2 = await createCrossHostGitSnapshot(src)
  await applyCrossHostGitSnapshot(dst, snap2)
  expect(existsSync(join(dst, 'scratch-untracked.ts'))).toBe(false)

  symlinkSync(outside, join(dst, 'escape-link'))
  await expect(
    applyCrossHostGitSnapshot(dst, {
      fileDelta: {
        writes: [{ relativePath: 'escape-link/pwn.txt', contentBase64: 'WA==' }],
        deletes: []
      }
    })
  ).rejects.toThrow(/symlink/i)
  expect(existsSync(join(outside, 'pwn.txt'))).toBe(false)

  // Unsent local untracked file on src must NEVER be deleted if dst subsequently sends an empty snapshot to src.
  writeFileSync(join(src, 'unsent-local.ts'), 'precious-local-work')
  await createCrossHostGitSnapshot(src)
  await applyCrossHostGitSnapshot(src, { fileDelta: { writes: [], deletes: [] } })
  expect(readFileSync(join(src, 'unsent-local.ts'), 'utf8')).toBe('precious-local-work')
})

it('classifies 127.example.com as public while keeping 127.0.0.0/8 IPv4 as loopback', () => {
  expect(classifyRemotePairingHostname('127.0.0.1')).toBe('loopback')
  expect(classifyRemotePairingHostname('127.255.0.1')).toBe('loopback')
  expect(classifyRemotePairingHostname('127.example.com')).toBe('public')
})

it('updates StructuredAgentSessionLiveTextRows when fixed-length command tail previews scroll', () => {
  let reader: ((epoch: string) => readonly unknown[]) | null = null
  const streamToken = {}
  const hub = new CommandOutputBackpressureHub({
    now: () => 0,
    onLivePublishDue: () => {},
    schedule: () => () => {}
  })
  let rawOutput = `${'a'.repeat(17_000)}TAIL_ONE`
  const cmdItem = { type: 'commandExecution', id: 'c1' }
  const rows = new StructuredAgentSessionLiveTextRows(
    {
      bindLiveText: (source) => {
        reader = (epoch) => source.read(epoch)
        return () => {}
      },
      publishLiveText: vi.fn()
    },
    () => hub.formatLivePreview(rawOutput, 16_384),
    (_key, text) => codexRunningStreamBody(cmdItem, text),
    () => streamToken
  )
  rows.committed('k1')(
    {
      itemId: 'item-1',
      revision: 1,
      sequence: 1,
      observedAt: 1,
      body: codexRunningStreamBody(cmdItem, '')!
    },
    'ep1'
  )
  const firstJson = JSON.stringify(reader!('ep1')[0])
  expect(firstJson).toContain('TAIL_ONE')
  rawOutput = `${'b'.repeat(17_000)}TAIL_TWO`
  const secondJson = JSON.stringify(reader!('ep1')[0])
  expect(secondJson).toContain('TAIL_TWO')
})

it('enforces bucket ownership, parent symlink checks, empty dirs, and verbatim rollback in memory checkpoints', async () => {
  const claudeConfigDir = tempRoot()
  const cwd = '/work/project-alpha'
  const bucketName = encodeClaudeProjectPath(cwd)
  const bucketDir = join(claudeConfigDir, 'projects', bucketName)
  const emptyTopicDir = join(bucketDir, 'memory', 'empty-sub')
  mkdirSync(emptyTopicDir, { recursive: true })
  writeFileSync(join(bucketDir, 'memory', 'MEMORY.md'), 'v1')

  const key = { claudeConfigDir, sessionId: 's1', itemId: 'i1', cwd }
  await captureClaudeAutoMemoryCheckpoint(key)

  writeFileSync(join(bucketDir, 'memory', 'MEMORY.md'), 'live-before-fail')
  symlinkSync('MEMORY.md', join(bucketDir, 'memory', 'link.md'))
  const rb = await prepareClaudeAutoMemoryRollback(key)
  rmSync(join(bucketDir, 'memory'), { recursive: true, force: true })
  expect(await rb.rollback()).toBe(true)
  expect(readFileSync(join(bucketDir, 'memory', 'MEMORY.md'), 'utf8')).toBe('live-before-fail')
  expect(lstatSync(join(bucketDir, 'memory', 'link.md')).isSymbolicLink()).toBe(true)
  expect(existsSync(emptyTopicDir)).toBe(true)

  rmSync(emptyTopicDir, { recursive: true, force: true })
  expect(await restoreClaudeAutoMemoryCheckpoint(key)).toBe('restored')
  expect(existsSync(emptyTopicDir)).toBe(true)

  const outside = tempRoot()
  rmSync(bucketDir, { recursive: true, force: true })
  symlinkSync(outside, bucketDir)
  await expect(restoreClaudeAutoMemoryCheckpoint(key)).rejects.toThrow(/symlink/i)

  const cfg2 = tempRoot()
  const sharedPrefix = `/work/${'p'.repeat(205)}`
  const cwdOne = `${sharedPrefix}/alpha`
  const cwdTwo = `${sharedPrefix}/beta`
  const siblingBucket = join(
    cfg2,
    'projects',
    `${encodeClaudeProjectPath(cwdTwo).slice(0, 200)}-foreignhash`
  )
  mkdirSync(join(siblingBucket, 'memory'), { recursive: true })
  writeFileSync(join(siblingBucket, 'memory', 'MEMORY.md'), 'beta-precious')
  const longKey = { claudeConfigDir: cfg2, sessionId: 's-long', itemId: 'i-long', cwd: cwdOne }
  await captureClaudeAutoMemoryCheckpoint(longKey)
  expect(await restoreClaudeAutoMemoryCheckpoint(longKey)).toBe('restored')
  expect(readFileSync(join(siblingBucket, 'memory', 'MEMORY.md'), 'utf8')).toBe('beta-precious')
})
