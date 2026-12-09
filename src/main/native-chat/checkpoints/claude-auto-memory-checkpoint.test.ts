import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeClaudeProjectPath } from '../../ai-vault/scanners/claude/claude-project-dir-encoding'
import {
  captureClaudeAutoMemoryCheckpoint,
  prepareClaudeAutoMemoryRollback,
  pruneClaudeAutoMemoryCheckpoints,
  restoreClaudeAutoMemoryCheckpoint
} from './claude-auto-memory-checkpoint'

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

describe('claude-auto-memory-checkpoint', () => {
  it('captures turn baselines of external memory/ and atomically restores or deletes post-turn memory drift', async () => {
    const claudeConfigDir = await makeTempDir('orca-claude-cfg-')
    const workspaceDir = '/Users/tester/workspaces/demo-project'
    const bucket = encodeClaudeProjectPath(workspaceDir)
    const memoryDir = join(claudeConfigDir, 'projects', bucket, 'memory')

    // Turn 1: memory/ does not exist yet
    await captureClaudeAutoMemoryCheckpoint({
      claudeConfigDir,
      sessionId: 'sess-1',
      itemId: 'turn-1',
      cwd: workspaceDir
    })

    // During Turn 1, Claude creates MEMORY.md and architecture.md
    await mkdir(memoryDir, { recursive: true })
    await writeFile(join(memoryDir, 'MEMORY.md'), '# Project Memory v1\n')
    await writeFile(join(memoryDir, 'architecture.md'), 'initial notes\n')

    // Turn 2 baseline captures v1
    await captureClaudeAutoMemoryCheckpoint({
      claudeConfigDir,
      sessionId: 'sess-1',
      itemId: 'turn-2',
      cwd: workspaceDir
    })

    // During Turn 2, Claude mutates MEMORY.md and adds polluted.md
    await writeFile(join(memoryDir, 'MEMORY.md'), '# Hallucinated Memory v2\n')
    await writeFile(join(memoryDir, 'polluted.md'), 'wrong assumption\n')

    // Rewind to Turn 2 baseline: restores v1 and deletes polluted.md
    const restoredTurn2 = await restoreClaudeAutoMemoryCheckpoint({
      claudeConfigDir,
      sessionId: 'sess-1',
      itemId: 'turn-2',
      cwd: workspaceDir
    })
    expect(restoredTurn2).toBe('restored')
    expect(await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')).toBe('# Project Memory v1\n')
    expect(await readFile(join(memoryDir, 'architecture.md'), 'utf8')).toBe('initial notes\n')
    await expect(stat(join(memoryDir, 'polluted.md'))).rejects.toThrow()

    // Prepare rollback guard before rewinding to Turn 1, then rewind to Turn 1 (removes memoryDir completely)
    const rollbackGuard = await prepareClaudeAutoMemoryRollback({
      claudeConfigDir,
      sessionId: 'sess-1',
      itemId: 'turn-1',
      cwd: workspaceDir
    })
    await restoreClaudeAutoMemoryCheckpoint({
      claudeConfigDir,
      sessionId: 'sess-1',
      itemId: 'turn-1',
      cwd: workspaceDir
    })
    await expect(stat(memoryDir)).rejects.toThrow()

    // Verify atomic undo restores pre-rewind Turn 2 memory state if workspace restore later fails
    expect(await rollbackGuard.rollback()).toBe(true)
    expect(await readFile(join(memoryDir, 'MEMORY.md'), 'utf8')).toBe('# Project Memory v1\n')

    await pruneClaudeAutoMemoryCheckpoints(claudeConfigDir, 'sess-1', ['turn-2'])
    expect(
      await restoreClaudeAutoMemoryCheckpoint({
        claudeConfigDir,
        sessionId: 'sess-1',
        itemId: 'turn-2',
        cwd: workspaceDir
      })
    ).toBe('no-snapshot')
  })
})
