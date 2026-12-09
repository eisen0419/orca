import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { durableWriteTempPath, writeFileDurable } from '../../filesystem/durable-file-write'
import {
  applyMemoryBucketState,
  assertNoSymlinkMemoryChain,
  collectMemoryFiles,
  copyMemoryDirVerbatim,
  discoverMatchingBucketNames,
  MEMORY_CHECKPOINTS_DIR,
  swapDirectoryIntoPlace,
  verifyWorkspaceOwnsMemoryBucket,
  type CapturedMemoryBucket,
  type CapturedMemoryFile
} from './claude-auto-memory-bucket-fs'

export type { CapturedMemoryBucket, CapturedMemoryFile }

export type ClaudeAutoMemorySnapshot = {
  version: 1
  cwd: string
  capturedAt: number
  buckets: CapturedMemoryBucket[]
}

const hashKey = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 32)
const sessionSnapshotDir = (claudeConfigDir: string, sessionId: string): string =>
  join(claudeConfigDir, MEMORY_CHECKPOINTS_DIR, hashKey(sessionId))
const itemSnapshotPath = (claudeConfigDir: string, sessionId: string, itemId: string): string =>
  join(sessionSnapshotDir(claudeConfigDir, sessionId), `${hashKey(itemId)}.json`)

async function snapshotLiveBuckets(
  claudeConfigDir: string,
  cwd: string
): Promise<CapturedMemoryBucket[]> {
  const bucketNames = await discoverMatchingBucketNames(claudeConfigDir, cwd)
  const budget = { bytes: 0, count: 0 }
  const buckets: CapturedMemoryBucket[] = []
  for (const bucketName of bucketNames) {
    await assertNoSymlinkMemoryChain(claudeConfigDir, bucketName)
    const memoryDir = join(claudeConfigDir, 'projects', bucketName, 'memory')
    const collected = await collectMemoryFiles(memoryDir, '', budget)
    buckets.push({
      bucketName,
      exists: collected.exists,
      files: collected.files,
      ...(collected.dirs.length > 0 ? { dirs: collected.dirs } : {})
    })
  }
  return buckets
}

export async function captureClaudeAutoMemoryCheckpoint(input: {
  claudeConfigDir: string
  sessionId: string
  itemId: string
  cwd: string
  signal?: AbortSignal
}): Promise<void> {
  if (input.signal?.aborted) {
    return
  }
  const buckets = await snapshotLiveBuckets(input.claudeConfigDir, input.cwd)
  if (input.signal?.aborted) {
    return
  }
  const snapshot: ClaudeAutoMemorySnapshot = {
    version: 1,
    cwd: input.cwd,
    capturedAt: Date.now(),
    buckets
  }
  const targetPath = itemSnapshotPath(input.claudeConfigDir, input.sessionId, input.itemId)
  await mkdir(dirname(targetPath), { recursive: true })
  await writeFileDurable(durableWriteTempPath(targetPath), targetPath, JSON.stringify(snapshot))
}

export type ClaudeAutoMemoryRollback = {
  rollback: () => Promise<boolean>
  cleanup: () => Promise<void>
}

export type ClaudeAutoMemoryCheckpointKey = {
  claudeConfigDir: string
  sessionId: string
  itemId: string
  cwd: string
}

async function readClaudeAutoMemorySnapshot(
  claudeConfigDir: string,
  sessionId: string,
  itemId: string
): Promise<ClaudeAutoMemorySnapshot | null> {
  try {
    const raw = await readFile(itemSnapshotPath(claudeConfigDir, sessionId, itemId), 'utf8')
    const parsed = JSON.parse(raw) as ClaudeAutoMemorySnapshot
    return parsed?.version === 1 && Array.isArray(parsed.buckets) ? parsed : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function prepareClaudeAutoMemoryRollback(
  input: ClaudeAutoMemoryCheckpointKey
): Promise<ClaudeAutoMemoryRollback> {
  const snapshot = await readClaudeAutoMemorySnapshot(
    input.claudeConfigDir,
    input.sessionId,
    input.itemId
  )
  const snapshotBuckets: string[] = []
  for (const b of snapshot?.buckets ?? []) {
    if (await verifyWorkspaceOwnsMemoryBucket(input.claudeConfigDir, b.bucketName, input.cwd)) {
      snapshotBuckets.push(b.bucketName)
    }
  }
  const liveBuckets = await discoverMatchingBucketNames(input.claudeConfigDir, input.cwd)
  const allBuckets = [...new Set([...liveBuckets, ...snapshotBuckets])].sort()
  const rollbackRoot = join(
    input.claudeConfigDir,
    MEMORY_CHECKPOINTS_DIR,
    `.rollback-${randomUUID()}`
  )
  const entries: { bucketName: string; backupDir: string | null }[] = []
  for (const bucketName of allBuckets) {
    await assertNoSymlinkMemoryChain(input.claudeConfigDir, bucketName)
    const memoryDir = join(input.claudeConfigDir, 'projects', bucketName, 'memory')
    const existing = await lstat(memoryDir).catch(() => null)
    if (existing) {
      const backupDir = join(rollbackRoot, bucketName, 'memory')
      await copyMemoryDirVerbatim(memoryDir, backupDir)
      entries.push({ bucketName, backupDir })
    } else {
      entries.push({ bucketName, backupDir: null })
    }
  }
  const cleanup = async (): Promise<void> => {
    await rm(rollbackRoot, { recursive: true, force: true }).catch(() => undefined)
  }
  return {
    cleanup,
    rollback: async () => {
      let ok = true
      for (const entry of entries) {
        try {
          await assertNoSymlinkMemoryChain(input.claudeConfigDir, entry.bucketName)
          const bucketDir = join(input.claudeConfigDir, 'projects', entry.bucketName)
          const memoryDir = join(bucketDir, 'memory')
          if (!entry.backupDir) {
            const cur = await lstat(memoryDir).catch(() => null)
            if (cur) {
              await rm(memoryDir, { recursive: true, force: true })
            }
            continue
          }
          const stageDir = join(bucketDir, `.memory-rb-${randomUUID()}`)
          await copyMemoryDirVerbatim(entry.backupDir, stageDir)
          await swapDirectoryIntoPlace(stageDir, memoryDir)
        } catch {
          ok = false
        }
      }
      if (ok) {
        await cleanup()
      }
      return ok
    }
  }
}

export async function restoreClaudeAutoMemoryCheckpoint(
  input: ClaudeAutoMemoryCheckpointKey
): Promise<'restored' | 'no-snapshot'> {
  const snapshot = await readClaudeAutoMemorySnapshot(
    input.claudeConfigDir,
    input.sessionId,
    input.itemId
  )
  if (!snapshot) {
    return 'no-snapshot'
  }
  for (const bucket of snapshot.buckets) {
    if (
      !(await verifyWorkspaceOwnsMemoryBucket(input.claudeConfigDir, bucket.bucketName, input.cwd))
    ) {
      throw new Error(`Refusing foreign Claude memory bucket in snapshot: ${bucket.bucketName}`)
    }
    await assertNoSymlinkMemoryChain(input.claudeConfigDir, bucket.bucketName)
  }
  const liveBucketNames = await discoverMatchingBucketNames(input.claudeConfigDir, input.cwd)
  const recordedByName = new Map(snapshot.buckets.map((bucket) => [bucket.bucketName, bucket]))
  for (const bucketName of [...new Set([...recordedByName.keys(), ...liveBucketNames])].sort()) {
    const recorded = recordedByName.get(bucketName) ?? { bucketName, exists: false, files: [] }
    await applyMemoryBucketState(input.claudeConfigDir, recorded)
  }
  return 'restored'
}

export async function pruneClaudeAutoMemoryCheckpoints(
  claudeConfigDir: string,
  sessionId: string,
  removedItemIds: readonly string[]
): Promise<void> {
  await Promise.all(
    removedItemIds.map((id) =>
      rm(itemSnapshotPath(claudeConfigDir, sessionId, id), { force: true }).catch(() => undefined)
    )
  )
}

export async function deleteClaudeAutoMemorySessionCheckpoints(
  claudeConfigDir: string,
  sessionId: string
): Promise<void> {
  await rm(sessionSnapshotDir(claudeConfigDir, sessionId), { recursive: true, force: true }).catch(
    () => undefined
  )
}
