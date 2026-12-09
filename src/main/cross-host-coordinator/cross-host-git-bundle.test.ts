import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyCrossHostGitSnapshot,
  createCrossHostGitSnapshot,
  isExcludedCrossHostSyncPath,
  normalizeGitRemoteCanonicalKey
} from './cross-host-git-bundle'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], { cwd })
  return stdout.trim()
}

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('cross-host-git-bundle', () => {
  it('normalizes SSH and HTTPS remote URLs to canonical keys', () => {
    expect(normalizeGitRemoteCanonicalKey('git@github.com:eisen0419/orca.git')).toBe(
      'github.com/eisen0419/orca'
    )
    expect(normalizeGitRemoteCanonicalKey('https://github.com/stablyai/orca.git')).toBe(
      'github.com/stablyai/orca'
    )
    expect(normalizeGitRemoteCanonicalKey(null)).toBeNull()
  })

  it('excludes credential and machine-local files while allowing safe templates', () => {
    expect(isExcludedCrossHostSyncPath('.env')).toBe(true)
    expect(isExcludedCrossHostSyncPath('apps/web/.env.local')).toBe(true)
    expect(isExcludedCrossHostSyncPath('certs/private.key')).toBe(true)
    expect(isExcludedCrossHostSyncPath('CLAUDE.local.md')).toBe(true)
    expect(isExcludedCrossHostSyncPath('.env.example')).toBe(false)
    expect(isExcludedCrossHostSyncPath('src/index.ts')).toBe(false)
  })

  it('snapshots unpushed commits and uncommitted changes without mutating source index or HEAD, and applies cleanly', async () => {
    const originDir = await makeTempDir('orca-bundle-origin-')
    await git(originDir, ['init', '--bare', '-b', 'main'])

    const sourceDir = await makeTempDir('orca-bundle-src-')
    await git(sourceDir, ['init', '-b', 'main'])
    await git(sourceDir, ['config', 'user.name', 'Test User'])
    await git(sourceDir, ['config', 'user.email', 'test@orca.local'])
    await git(sourceDir, ['remote', 'add', 'origin', originDir])

    await writeFile(join(sourceDir, 'tracked.txt'), 'base-v1\n')
    await writeFile(join(sourceDir, 'obsolete.txt'), 'remove-me\n')
    await git(sourceDir, ['add', '.'])
    await git(sourceDir, ['commit', '-m', 'initial'])
    await git(sourceDir, ['push', '-u', 'origin', 'main'])

    const targetDir = await makeTempDir('orca-bundle-dst-')
    await git(targetDir, ['clone', originDir, '.'])
    await git(targetDir, ['config', 'user.name', 'Test User'])
    await git(targetDir, ['config', 'user.email', 'test@orca.local'])

    // Add an unpushed local commit on sourceDir
    await writeFile(join(sourceDir, 'committed-local.txt'), 'unpushed-commit\n')
    await git(sourceDir, ['add', 'committed-local.txt'])
    await git(sourceDir, ['commit', '-m', 'local unpushed commit'])
    const expectedHead = await git(sourceDir, ['rev-parse', 'HEAD'])

    // Add dirty unstaged edit, untracked file, deleted file, and excluded secret files
    await writeFile(join(sourceDir, 'tracked.txt'), 'dirty-v2\n')
    await writeFile(join(sourceDir, 'untracked.ts'), 'export const x = 42\n')
    await rm(join(sourceDir, 'obsolete.txt'))
    await writeFile(join(sourceDir, '.env.local'), 'SECRET_TOKEN=never-sync\n')
    await writeFile(join(sourceDir, '.env.example'), 'SECRET_TOKEN=\n')

    const statusBefore = await git(sourceDir, ['status', '--porcelain=v1'])
    const headBefore = await git(sourceDir, ['rev-parse', 'HEAD'])

    const snapshot = await createCrossHostGitSnapshot(sourceDir)

    // Source worktree HEAD and git status must remain untouched
    expect(await git(sourceDir, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(await git(sourceDir, ['status', '--porcelain=v1'])).toBe(statusBefore)
    expect(snapshot.branch).toBe('main')
    expect(snapshot.headSha).toBe(expectedHead)
    expect(snapshot.bundleBase64).toBeTruthy()
    expect(snapshot.skippedSecrets).toContain('.env.local')

    const applied = await applyCrossHostGitSnapshot(targetDir, {
      bundleBase64: snapshot.bundleBase64,
      branch: snapshot.branch,
      headSha: snapshot.headSha,
      fileDelta: snapshot.fileDelta
    })

    expect(applied.appliedBundle).toBe(true)
    expect(applied.headSha).toBe(expectedHead)
    expect(await readFile(join(targetDir, 'committed-local.txt'), 'utf8')).toBe('unpushed-commit\n')
    expect(await readFile(join(targetDir, 'tracked.txt'), 'utf8')).toBe('dirty-v2\n')
    expect(await readFile(join(targetDir, 'untracked.ts'), 'utf8')).toBe('export const x = 42\n')
    expect(await readFile(join(targetDir, '.env.example'), 'utf8')).toBe('SECRET_TOKEN=\n')
    await expect(stat(join(targetDir, 'obsolete.txt'))).rejects.toThrow()
    await expect(stat(join(targetDir, '.env.local'))).rejects.toThrow()
  })

  it('preserves 3-state (HEAD + Staged Index + Working Tree) across bundle apply and refuses non-fast-forward target divergence', async () => {
    const originDir = await makeTempDir('orca-3state-origin-')
    await git(originDir, ['init', '--bare', '-b', 'main'])

    const sourceDir = await makeTempDir('orca-3state-src-')
    await git(sourceDir, ['init', '-b', 'main'])
    await git(sourceDir, ['config', 'user.name', 'Test User'])
    await git(sourceDir, ['config', 'user.email', 'test@orca.local'])
    await git(sourceDir, ['remote', 'add', 'origin', originDir])

    await writeFile(join(sourceDir, 'partial.ts'), 'export const step = 0\n')
    await git(sourceDir, ['add', '.'])
    await git(sourceDir, ['commit', '-m', 'base'])
    await git(sourceDir, ['push', '-u', 'origin', 'main'])

    const targetDir = await makeTempDir('orca-3state-dst-')
    await git(targetDir, ['clone', originDir, '.'])
    await git(targetDir, ['config', 'user.name', 'Test User'])
    await git(targetDir, ['config', 'user.email', 'test@orca.local'])

    // Stage v1 in index, then write v2 unstaged in working tree (MM state)
    await writeFile(join(sourceDir, 'partial.ts'), 'export const step = 1\n')
    await git(sourceDir, ['add', 'partial.ts'])
    await writeFile(join(sourceDir, 'partial.ts'), 'export const step = 2\n')

    const snapshot = await createCrossHostGitSnapshot(sourceDir)
    expect(snapshot.stagedPaths).toContain('partial.ts')

    const applied = await applyCrossHostGitSnapshot(targetDir, {
      bundleBase64: snapshot.bundleBase64,
      branch: snapshot.branch,
      headSha: snapshot.headSha,
      fileDelta: snapshot.fileDelta,
      stagedPaths: snapshot.stagedPaths
    })
    expect(applied.appliedBundle).toBe(true)
    // Working tree has step = 2, while git index (:0:partial.ts) has step = 1!
    expect(await readFile(join(targetDir, 'partial.ts'), 'utf8')).toBe('export const step = 2\n')
    expect(await git(targetDir, ['show', ':0:partial.ts'])).toBe('export const step = 1')

    // Now create an unpushed diverging commit on targetDir and verify fast-forward safety refuses overwrite
    await git(targetDir, ['reset', '--hard', 'HEAD'])
    await writeFile(join(targetDir, 'local-only.ts'), 'export const local = true\n')
    await git(targetDir, ['add', 'local-only.ts'])
    await git(targetDir, ['commit', '-m', 'local diverged commit'])

    await expect(
      applyCrossHostGitSnapshot(targetDir, {
        bundleBase64: snapshot.bundleBase64,
        branch: snapshot.branch,
        headSha: snapshot.headSha,
        fileDelta: snapshot.fileDelta
      })
    ).rejects.toThrow(/diverged/i)
  })

  it('purges staged secret files from the bundle index and strips credentials from remoteUrl', async () => {
    const sourceDir = await makeTempDir('orca-staged-secret-src-')
    await git(sourceDir, ['init', '-b', 'main'])
    await git(sourceDir, ['config', 'user.name', 'Test User'])
    await git(sourceDir, ['config', 'user.email', 'test@orca.local'])
    await git(sourceDir, [
      'remote',
      'add',
      'origin',
      'https://user:ghp_super_secret_token@github.com/eisen0419/orca.git'
    ])
    await writeFile(join(sourceDir, 'safe.ts'), 'export const safe = 1\n')
    await git(sourceDir, ['add', 'safe.ts'])
    await git(sourceDir, ['commit', '-m', 'base'])

    // Accidentally stage a secret .env file into the git index alongside a normal staged file
    await writeFile(join(sourceDir, '.env.production'), 'API_SECRET=leak-me-not\n')
    await writeFile(join(sourceDir, 'feature.ts'), 'export const feat = 2\n')
    await git(sourceDir, ['add', '.env.production', 'feature.ts'])

    const snapshot = await createCrossHostGitSnapshot(sourceDir)
    expect(snapshot.remoteUrl).toBe('https://github.com/eisen0419/orca.git')
    expect(snapshot.remoteUrl).not.toContain('ghp_super_secret_token')
    expect(snapshot.skippedSecrets).toContain('.env.production')

    const targetDir = await makeTempDir('orca-staged-secret-dst-')
    await git(targetDir, ['init', '-b', 'main'])
    await applyCrossHostGitSnapshot(targetDir, snapshot)

    expect(await readFile(join(targetDir, 'feature.ts'), 'utf8')).toBe('export const feat = 2\n')
    await expect(stat(join(targetDir, '.env.production'))).rejects.toThrow()
    expect(await git(targetDir, ['ls-files'])).not.toContain('.env.production')
  })

  it('skips untracked dist/.app bundles, nested git repos, and oversized files without throwing, and includes tracked files for no-remote repos', async () => {
    const scratchDir = await makeTempDir('orca-dirty-scratch-')
    await git(scratchDir, ['init', '-b', 'main'])
    await git(scratchDir, ['config', 'user.name', 'Test User'])
    await git(scratchDir, ['config', 'user.email', 'test@orca.local'])

    await writeFile(join(scratchDir, 'README.md'), '# Scratch Repo\n')
    await git(scratchDir, ['add', 'README.md'])
    await git(scratchDir, ['commit', '-m', 'init'])

    const frameworkDir = join(
      scratchDir,
      'dist',
      'Orca-CrossHost.app',
      'Contents',
      'Frameworks',
      'Electron Framework.framework'
    )
    await mkdir(frameworkDir, { recursive: true })
    await writeFile(join(frameworkDir, 'Electron Framework'), Buffer.alloc(4096, 0x7f))

    const nestedRepo = join(scratchDir, 'orca')
    await mkdir(nestedRepo, { recursive: true })
    await git(nestedRepo, ['init', '-b', 'main'])
    await writeFile(join(nestedRepo, 'nested.ts'), 'export const nested = true\n')

    await writeFile(join(scratchDir, 'huge-data.dat'), Buffer.alloc(2048, 0x42))
    await mkdir(join(scratchDir, 'scripts'), { recursive: true })
    await writeFile(join(scratchDir, 'scripts', 'verify.sh'), '#!/bin/sh\necho ok\n')

    const snapshot = await createCrossHostGitSnapshot(scratchDir, {
      maxBytes: 16 * 1024,
      singleFileMaxBytes: 1024
    })

    const syncedPaths = snapshot.fileDelta.writes.map((w) => w.relativePath).sort()
    expect(syncedPaths).toEqual(['README.md', 'scripts/verify.sh'])
    expect(snapshot.stagedPaths).toEqual([])
    expect(snapshot.skippedOversized).toEqual(
      expect.arrayContaining(['dist', 'orca', 'huge-data.dat'])
    )
  })
})
