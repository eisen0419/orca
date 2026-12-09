import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import {
  encodeClaudeProjectPath,
  encodeClaudeProjectPaths,
  isClaudeProjectOwnBucketName
} from '../../ai-vault/scanners/claude/claude-project-dir-encoding'
import { durableWriteTempPath, writeFileDurable } from '../../filesystem/durable-file-write'

const MEMORY_CHECKPOINTS_DIR = '.orca-memory-checkpoints'
const MAX_SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024
const MAX_SNAPSHOT_FILES = 256

export type CapturedMemoryFile = { relativePath: string; contentBase64: string; mode: number }
export type CapturedMemoryBucket = {
  bucketName: string
  exists: boolean
  files: CapturedMemoryFile[]
}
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

function isSafeRelativeMemoryPath(relativePath: string): boolean {
  if (!relativePath || relativePath.startsWith('/') || relativePath.includes('\\')) {
    return false
  }
  const normalized = posix.normalize(relativePath)
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith('../')
}

async function discoverMatchingBucketNames(
  claudeConfigDir: string,
  cwd: string
): Promise<string[]> {
  const projectsDir = join(claudeConfigDir, 'projects')
  const encodedVariants = encodeClaudeProjectPaths(cwd)
  let entries: Dirent[] = []
  try {
    entries = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const matched = new Set<string>()
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    if (encodedVariants.some((encoded) => isClaudeProjectOwnBucketName(entry.name, encoded))) {
      matched.add(entry.name)
    }
  }
  if (matched.size === 0) {
    const canonical = encodeClaudeProjectPath(cwd)
    if (canonical.length <= 200) {
      matched.add(canonical)
    }
  }
  return [...matched].sort()
}

async function collectMemoryFiles(
  memoryDir: string,
  prefix = '',
  budget = { bytes: 0, count: 0 }
): Promise<{ exists: boolean; files: CapturedMemoryFile[] }> {
  let entries: Dirent[]
  try {
    entries = await readdir(prefix ? join(memoryDir, prefix) : memoryDir, { withFileTypes: true })
  } catch (error) {
    if (prefix === '' && (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, files: [] }
    }
    throw error
  }
  const files: CapturedMemoryFile[] = []
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of sorted) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (!isSafeRelativeMemoryPath(rel)) {
      continue
    }
    const absPath = join(memoryDir, ...rel.split('/'))
    if (entry.isDirectory()) {
      const nested = await collectMemoryFiles(memoryDir, rel, budget)
      files.push(...nested.files)
      continue
    }
    if (!entry.isFile()) {
      continue
    }
    const fileStat = await stat(absPath)
    if (
      budget.count + 1 > MAX_SNAPSHOT_FILES ||
      budget.bytes + fileStat.size > MAX_SNAPSHOT_TOTAL_BYTES
    ) {
      throw new Error('Claude auto-memory snapshot exceeded size budget')
    }
    const content = await readFile(absPath)
    budget.count += 1
    budget.bytes += content.byteLength
    files.push({
      relativePath: rel,
      contentBase64: content.toString('base64'),
      mode: fileStat.mode & 0o777
    })
  }
  return { exists: true, files }
}

async function applyMemoryBucketState(
  claudeConfigDir: string,
  bucket: CapturedMemoryBucket
): Promise<void> {
  const memoryDir = join(claudeConfigDir, 'projects', bucket.bucketName, 'memory')
  if (!bucket.exists) {
    await rm(memoryDir, { recursive: true, force: true })
    return
  }
  const stagingDir = join(
    claudeConfigDir,
    'projects',
    bucket.bucketName,
    `.memory-restore-${process.pid}-${Date.now().toString(36)}`
  )
  await rm(stagingDir, { recursive: true, force: true })
  await mkdir(stagingDir, { recursive: true })
  try {
    for (const file of bucket.files) {
      if (!isSafeRelativeMemoryPath(file.relativePath)) {
        throw new Error(`Invalid relative memory path: ${file.relativePath}`)
      }
      const targetPath = join(stagingDir, ...file.relativePath.split('/'))
      await mkdir(dirname(targetPath), { recursive: true })
      await writeFileDurable(
        durableWriteTempPath(targetPath),
        targetPath,
        Buffer.from(file.contentBase64, 'base64')
      )
      if (process.platform !== 'win32' && file.mode > 0) {
        await chmod(targetPath, file.mode).catch(() => undefined)
      }
    }
    await rm(memoryDir, { recursive: true, force: true })
    await rename(stagingDir, memoryDir)
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

async function snapshotLiveBuckets(
  claudeConfigDir: string,
  cwd: string,
  extraBuckets: readonly string[] = []
): Promise<CapturedMemoryBucket[]> {
  const discovered = await discoverMatchingBucketNames(claudeConfigDir, cwd)
  const bucketNames = [...new Set([...discovered, ...extraBuckets])].sort()
  const budget = { bytes: 0, count: 0 }
  const buckets: CapturedMemoryBucket[] = []
  for (const bucketName of bucketNames) {
    const memoryDir = join(claudeConfigDir, 'projects', bucketName, 'memory')
    const collected = await collectMemoryFiles(memoryDir, '', budget)
    buckets.push({
      bucketName,
      exists: collected.exists,
      files: collected.files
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
}

export async function prepareClaudeAutoMemoryRollback(input: {
  claudeConfigDir: string
  sessionId: string
  itemId: string
  cwd: string
}): Promise<ClaudeAutoMemoryRollback> {
  const snapshot = await readClaudeAutoMemorySnapshot(
    input.claudeConfigDir,
    input.sessionId,
    input.itemId
  )
  const extraBuckets = snapshot ? snapshot.buckets.map((bucket) => bucket.bucketName) : []
  const preRestoreBuckets = await snapshotLiveBuckets(input.claudeConfigDir, input.cwd, extraBuckets)
  return {
    rollback: async () => {
      let ok = true
      for (const bucket of preRestoreBuckets) {
        try {
          await applyMemoryBucketState(input.claudeConfigDir, bucket)
        } catch {
          ok = false
        }
      }
      return ok
    }
  }
}

async function readClaudeAutoMemorySnapshot(
  claudeConfigDir: string,
  sessionId: string,
  itemId: string
): Promise<ClaudeAutoMemorySnapshot | null> {
  const path = itemSnapshotPath(claudeConfigDir, sessionId, itemId)
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as ClaudeAutoMemorySnapshot
    if (parsed?.version !== 1 || !Array.isArray(parsed.buckets)) {
      return null
    }
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function restoreClaudeAutoMemoryCheckpoint(input: {
  claudeConfigDir: string
  sessionId: string
  itemId: string
  cwd: string
}): Promise<'restored' | 'no-snapshot'> {
  const snapshot = await readClaudeAutoMemorySnapshot(
    input.claudeConfigDir,
    input.sessionId,
    input.itemId
  )
  if (!snapshot) {
    return 'no-snapshot'
  }
  const liveBucketNames = await discoverMatchingBucketNames(input.claudeConfigDir, input.cwd)
  const recordedByName = new Map(snapshot.buckets.map((bucket) => [bucket.bucketName, bucket]))
  const allNames = [...new Set([...recordedByName.keys(), ...liveBucketNames])].sort()
  for (const bucketName of allNames) {
    const recorded = recordedByName.get(bucketName) ?? {
      bucketName,
      exists: false,
      files: []
    }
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
    removedItemIds.map((itemId) =>
      rm(itemSnapshotPath(claudeConfigDir, sessionId, itemId), { force: true }).catch(
        () => undefined
      )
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
