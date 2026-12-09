import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { chmod, cp, lstat, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import {
  encodeClaudeProjectPath,
  encodeClaudeProjectPaths,
  isClaudeProjectOwnBucketName,
  mayBeHashedClaudeProjectBucketName
} from '../../ai-vault/scanners/claude/claude-project-dir-encoding'
import { cachedProjectDirCwd } from '../../ai-vault/scope/session-scanner-scope-discovery'
import { durableWriteTempPath, writeFileDurable } from '../../filesystem/durable-file-write'

export const MEMORY_CHECKPOINTS_DIR = '.orca-memory-checkpoints'
const MAX_SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024
const MAX_SNAPSHOT_FILES = 256

export type CapturedMemoryFile = { relativePath: string; contentBase64: string; mode: number }
export type CapturedMemoryBucket = {
  bucketName: string
  exists: boolean
  files: CapturedMemoryFile[]
  dirs?: string[]
}

export function isSafeBucketName(bucketName: string): boolean {
  return (
    Boolean(bucketName) &&
    bucketName !== '.' &&
    bucketName !== '..' &&
    !bucketName.includes('/') &&
    !bucketName.includes('\\')
  )
}

function claudeLongPathHash36(input: string): string {
  let hash = 0
  for (let i = 0; i < input.length; i += 1) {
    hash = (Math.imul(31, hash) + input.charCodeAt(i)) | 0
  }
  return Math.abs(hash).toString(36)
}

function normalizeCwdComparisonKey(cwd: string): string {
  const normalized = cwd.normalize('NFC').replace(/\\/g, '/')
  return normalized === '/' ? '/' : normalized.replace(/\/+$/, '')
}

function deterministicClaudeBucketCandidates(cwd: string): Set<string> {
  const rawTrimmed = cwd.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  const nfcTrimmed = normalizeCwdComparisonKey(cwd)
  const encodedVariants = encodeClaudeProjectPaths(cwd)
  const candidates = new Set<string>()
  for (const encoded of encodedVariants) {
    candidates.add(encoded)
    if (encoded.length > 200) {
      const prefix = encoded.slice(0, 200)
      for (const seed of [cwd, rawTrimmed, nfcTrimmed, encoded]) {
        candidates.add(`${prefix}-${claudeLongPathHash36(seed)}`)
      }
    }
  }
  return candidates
}

export async function verifyWorkspaceOwnsMemoryBucket(
  claudeConfigDir: string,
  bucketName: string,
  cwd: string
): Promise<boolean> {
  if (!isSafeBucketName(bucketName)) {
    return false
  }
  const encodedVariants = encodeClaudeProjectPaths(cwd)
  if (!encodedVariants.some((encoded) => isClaudeProjectOwnBucketName(bucketName, encoded))) {
    return false
  }
  const bucketDir = join(claudeConfigDir, 'projects', bucketName)
  const recordedCwd = await cachedProjectDirCwd(bucketDir, () => {}, 'claude').catch(() => null)
  if (recordedCwd !== null) {
    const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
    return fold(normalizeCwdComparisonKey(recordedCwd)) === fold(normalizeCwdComparisonKey(cwd))
  }
  if (!mayBeHashedClaudeProjectBucketName(bucketName)) {
    return encodedVariants.includes(bucketName)
  }
  return deterministicClaudeBucketCandidates(cwd).has(bucketName)
}

function isSafeRelativeMemoryPath(relativePath: string): boolean {
  if (!relativePath || relativePath.startsWith('/') || relativePath.includes('\\')) {
    return false
  }
  const normalized = posix.normalize(relativePath)
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith('../')
}

export async function assertNoSymlinkMemoryChain(
  claudeConfigDir: string,
  bucketName: string
): Promise<void> {
  if (!isSafeBucketName(bucketName)) {
    throw new Error(`Invalid Claude memory bucket name: ${bucketName}`)
  }
  const chain = [
    claudeConfigDir,
    join(claudeConfigDir, 'projects'),
    join(claudeConfigDir, 'projects', bucketName),
    join(claudeConfigDir, 'projects', bucketName, 'memory')
  ]
  for (const segment of chain) {
    const st = await lstat(segment).catch(() => null)
    if (st?.isSymbolicLink()) {
      throw new Error(`Refusing symlinked Claude memory path: ${segment}`)
    }
  }
}

export async function discoverMatchingBucketNames(
  claudeConfigDir: string,
  cwd: string
): Promise<string[]> {
  const projectsDir = join(claudeConfigDir, 'projects')
  const projectsStat = await lstat(projectsDir).catch(() => null)
  if (projectsStat?.isSymbolicLink()) {
    throw new Error('Refusing symlinked Claude projects directory')
  }
  let entries: Dirent[] = []
  try {
    entries = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const existingLowerNames = new Set(entries.map((entry) => entry.name.toLowerCase()))
  const matched = new Set<string>()
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue
    }
    if (await verifyWorkspaceOwnsMemoryBucket(claudeConfigDir, entry.name, cwd)) {
      matched.add(entry.name)
    }
  }
  if (matched.size === 0) {
    const canonical = encodeClaudeProjectPath(cwd)
    const trimmedCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
    const fallbackName =
      canonical.length <= 200
        ? canonical
        : `${canonical.slice(0, 200)}-${claudeLongPathHash36(trimmedCwd)}`
    const resolvesToExistingRejectedEntry =
      existingLowerNames.has(fallbackName.toLowerCase()) ||
      (await lstat(join(projectsDir, fallbackName)).catch(() => null)) !== null
    if (!resolvesToExistingRejectedEntry) {
      matched.add(fallbackName)
    }
  }
  return [...matched].sort()
}

export async function collectMemoryFiles(
  memoryDir: string,
  prefix = '',
  budget = { bytes: 0, count: 0 }
): Promise<{ exists: boolean; files: CapturedMemoryFile[]; dirs: string[] }> {
  let entries: Dirent[]
  try {
    entries = await readdir(prefix ? join(memoryDir, prefix) : memoryDir, { withFileTypes: true })
  } catch (error) {
    if (prefix === '' && (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, files: [], dirs: [] }
    }
    throw error
  }
  const files: CapturedMemoryFile[] = []
  const dirs: string[] = []
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of sorted) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (!isSafeRelativeMemoryPath(rel) || entry.isSymbolicLink()) {
      continue
    }
    const absPath = join(memoryDir, ...rel.split('/'))
    const entryStat = await lstat(absPath)
    if (entryStat.isSymbolicLink()) {
      continue
    }
    if (entryStat.isDirectory()) {
      dirs.push(rel)
      const nested = await collectMemoryFiles(memoryDir, rel, budget)
      files.push(...nested.files)
      dirs.push(...nested.dirs)
      continue
    }
    if (!entryStat.isFile()) {
      continue
    }
    if (
      budget.count + 1 > MAX_SNAPSHOT_FILES ||
      budget.bytes + entryStat.size > MAX_SNAPSHOT_TOTAL_BYTES
    ) {
      throw new Error('Claude auto-memory snapshot exceeded size budget')
    }
    const content = await readFile(absPath)
    budget.count += 1
    budget.bytes += content.byteLength
    files.push({
      relativePath: rel,
      contentBase64: content.toString('base64'),
      mode: entryStat.mode & 0o777
    })
  }
  return { exists: true, files, dirs }
}

export async function swapDirectoryIntoPlace(stagingDir: string, targetDir: string): Promise<void> {
  const existing = await lstat(targetDir).catch(() => null)
  if (existing?.isSymbolicLink()) {
    throw new Error('Refusing symlinked Claude memory target directory')
  }
  if (!existing) {
    await rename(stagingDir, targetDir)
    return
  }
  const swapOldDir = `${targetDir}.swap-${randomUUID()}`
  await rename(targetDir, swapOldDir)
  try {
    await rename(stagingDir, targetDir)
  } catch (error) {
    await rename(swapOldDir, targetDir).catch(() => undefined)
    throw error
  }
  await rm(swapOldDir, { recursive: true, force: true }).catch(() => undefined)
}

export async function applyMemoryBucketState(
  claudeConfigDir: string,
  bucket: CapturedMemoryBucket
): Promise<void> {
  await assertNoSymlinkMemoryChain(claudeConfigDir, bucket.bucketName)
  const bucketDir = join(claudeConfigDir, 'projects', bucket.bucketName)
  const memoryDir = join(bucketDir, 'memory')
  if (!bucket.exists) {
    const existing = await lstat(memoryDir).catch(() => null)
    if (existing) {
      await rm(memoryDir, { recursive: true, force: true })
    }
    return
  }
  const stagingDir = join(bucketDir, `.memory-restore-${randomUUID()}`)
  await mkdir(stagingDir, { recursive: true })
  try {
    for (const dirRel of bucket.dirs ?? []) {
      if (!isSafeRelativeMemoryPath(dirRel)) {
        throw new Error(`Invalid relative memory directory: ${dirRel}`)
      }
      await mkdir(join(stagingDir, ...dirRel.split('/')), { recursive: true })
    }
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
    await swapDirectoryIntoPlace(stagingDir, memoryDir)
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

export async function copyMemoryDirVerbatim(sourceDir: string, destDir: string): Promise<void> {
  await mkdir(dirname(destDir), { recursive: true })
  await cp(sourceDir, destDir, { recursive: true, verbatimSymlinks: true })
}
