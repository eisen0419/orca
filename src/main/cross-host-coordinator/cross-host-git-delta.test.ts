import { execFile } from 'node:child_process'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { scanCrossHostLocalDelta } from './cross-host-git-delta'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd })
}

describe('scanCrossHostLocalDelta', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('omits contentBase64 when knownHashes match and detects untracked deletions + HEAD reverts via baselinePaths', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'orca-delta-test-'))
    tempDirs.push(repoDir)
    await git(repoDir, ['init'])
    await git(repoDir, ['config', 'user.email', 'test@orca.local'])
    await git(repoDir, ['config', 'user.name', 'Orca Test'])
    await writeFile(join(repoDir, 'tracked.ts'), 'export const v = 1\n', 'utf8')
    await git(repoDir, ['add', 'tracked.ts'])
    await git(repoDir, ['commit', '-m', 'init'])

    await writeFile(join(repoDir, 'tracked.ts'), 'export const v = 2\n', 'utf8')
    await writeFile(join(repoDir, 'untracked.txt'), 'hello local\n', 'utf8')

    const first = await scanCrossHostLocalDelta(repoDir)
    expect(first.headSha).toBeTruthy()
    const trackedFirst = first.entries.find((e) => e.relativePath === 'tracked.ts')
    const untrackedFirst = first.entries.find((e) => e.relativePath === 'untracked.txt')
    expect(trackedFirst?.contentBase64).toBeTruthy()
    expect(untrackedFirst?.contentBase64).toBeTruthy()

    const knownHashes = {
      'tracked.ts': trackedFirst!.sha256,
      'untracked.txt': untrackedFirst!.sha256
    }

    const second = await scanCrossHostLocalDelta(repoDir, {
      knownHashes,
      baselinePaths: Object.keys(knownHashes)
    })
    expect(
      second.entries.find((e) => e.relativePath === 'tracked.ts')?.contentBase64
    ).toBeUndefined()
    expect(
      second.entries.find((e) => e.relativePath === 'untracked.txt')?.contentBase64
    ).toBeUndefined()

    // Delete untracked file and revert tracked file back to HEAD
    await unlink(join(repoDir, 'untracked.txt'))
    await git(repoDir, ['checkout', '--', 'tracked.ts'])

    const third = await scanCrossHostLocalDelta(repoDir, {
      knownHashes,
      baselinePaths: Object.keys(knownHashes)
    })
    expect(third.deletedPaths).toContain('untracked.txt')
    const revertedTracked = third.entries.find((e) => e.relativePath === 'tracked.ts')
    expect(revertedTracked).toBeDefined()
    expect(revertedTracked?.sha256).not.toBe(trackedFirst!.sha256)
    expect(Buffer.from(revertedTracked!.contentBase64!, 'base64').toString('utf8')).toBe(
      'export const v = 1\n'
    )
  })
})
