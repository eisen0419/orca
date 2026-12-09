import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { CrossHostGitFileDelta } from '../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  assertSafeWorktreePathNoSymlinks,
  isExcludedCrossHostSyncPath,
  normalizeSafeRelativePath,
  tryRunGit
} from './cross-host-git-helpers'

export const STAGED_LAYER_TRAILER = 'Orca-Cross-Host-Layer: staged-index-v1'
const SYNCED_UNTRACKED_MANIFEST_NAME = 'orca-cross-host-synced-untracked.json'

export type SyncedUntrackedEntry = { path: string; sha256: string }

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

function assertResolvedInsideRoot(realRoot: string, realTarget: string, label: string): void {
  const rel = relative(realRoot, realTarget)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing symlink escape outside worktree: ${label}`)
  }
}

export async function writeSafeWorktreeFileNoSymlinks(
  worktreePath: string,
  safeRelativePath: string,
  content: Buffer
): Promise<void> {
  const root = resolve(worktreePath)
  const targetFile = await assertSafeWorktreePathNoSymlinks(root, safeRelativePath)
  const realRoot = await realpath(root)
  const parts = safeRelativePath.split('/').filter(Boolean)
  let cur = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = join(cur, parts[i]!)
    const existing = await lstat(cur).catch(() => null)
    if (existing?.isSymbolicLink()) {
      throw new Error(`Refusing symlink directory in worktree: ${safeRelativePath}`)
    }
    if (!existing) {
      await mkdir(cur)
    }
  }
  const parentDir = dirname(targetFile)
  const parentBefore = await lstat(parentDir)
  if (parentBefore.isSymbolicLink()) {
    throw new Error(`Refusing symlink parent in worktree: ${safeRelativePath}`)
  }
  assertResolvedInsideRoot(realRoot, await realpath(parentDir), safeRelativePath)
  const leafStat = await lstat(targetFile).catch(() => null)
  if (leafStat?.isSymbolicLink() || leafStat?.isDirectory()) {
    throw new Error(`Refusing non-regular target file in worktree: ${safeRelativePath}`)
  }
  const tempFile = join(parentDir, `.orca-sync-tmp-${randomUUID()}`)
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(tempFile, flags, 0o666)
  let closed = false
  try {
    const [fdStat, tempLinkStat, parentAfter, realParentAfter] = await Promise.all([
      handle.stat(),
      lstat(tempFile),
      lstat(parentDir),
      realpath(parentDir)
    ])
    assertResolvedInsideRoot(realRoot, realParentAfter, safeRelativePath)
    if (
      parentAfter.isSymbolicLink() ||
      parentBefore.dev !== parentAfter.dev ||
      parentBefore.ino !== parentAfter.ino ||
      tempLinkStat.isSymbolicLink() ||
      fdStat.dev !== tempLinkStat.dev ||
      fdStat.ino !== tempLinkStat.ino
    ) {
      throw new Error(`Detected concurrent directory swap during sync write: ${safeRelativePath}`)
    }
    await handle.writeFile(content)
    await handle.close()
    closed = true
    const [leafBeforeRename, parentBeforeRename] = await Promise.all([
      lstat(targetFile).catch(() => null),
      lstat(parentDir)
    ])
    if (
      leafBeforeRename?.isSymbolicLink() ||
      leafBeforeRename?.isDirectory() ||
      parentBeforeRename.isSymbolicLink() ||
      parentBeforeRename.dev !== parentBefore.dev ||
      parentBeforeRename.ino !== parentBefore.ino
    ) {
      throw new Error(`Refusing unsafe target before atomic rename: ${safeRelativePath}`)
    }
    await rename(tempFile, targetFile)
  } catch (error) {
    if (!closed) {
      await handle.close().catch(() => undefined)
    }
    await unlink(tempFile).catch(() => undefined)
    throw error
  }
}

export async function deleteSafeWorktreeFileNoSymlinks(
  worktreePath: string,
  safeRelativePath: string
): Promise<boolean> {
  const root = resolve(worktreePath)
  const targetFile = await assertSafeWorktreePathNoSymlinks(root, safeRelativePath)
  const leafStat = await lstat(targetFile).catch(() => null)
  if (!leafStat) {
    return false
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new Error(`Refusing non-regular file delete in worktree: ${safeRelativePath}`)
  }
  const realRoot = await realpath(root)
  const realParent = await realpath(dirname(targetFile))
  assertResolvedInsideRoot(realRoot, realParent, safeRelativePath)
  await unlink(targetFile)
  return true
}

async function resolveSyncedUntrackedManifestPath(worktreePath: string): Promise<string | null> {
  const gitPath = (
    await tryRunGit(worktreePath, ['rev-parse', '--git-path', SYNCED_UNTRACKED_MANIFEST_NAME])
  )?.trim()
  return gitPath ? resolve(worktreePath, gitPath) : null
}

export async function readSyncedUntrackedManifest(
  worktreePath: string
): Promise<SyncedUntrackedEntry[]> {
  const manifestPath = await resolveSyncedUntrackedManifestPath(worktreePath)
  if (!manifestPath) {
    return []
  }
  try {
    const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as { entries?: unknown }
    if (!Array.isArray(parsed?.entries)) {
      return []
    }
    const out: SyncedUntrackedEntry[] = []
    for (const raw of parsed.entries) {
      if (!raw || typeof raw !== 'object') {
        continue
      }
      const rec = raw as { path?: unknown; sha256?: unknown }
      if (typeof rec.path === 'string' && typeof rec.sha256 === 'string') {
        try {
          out.push({ path: normalizeSafeRelativePath(rec.path), sha256: rec.sha256 })
        } catch {
          // Ignore malformed entry.
        }
      }
    }
    return out
  } catch {
    return []
  }
}

async function writeSyncedUntrackedManifest(
  worktreePath: string,
  entries: readonly SyncedUntrackedEntry[]
): Promise<void> {
  const manifestPath = await resolveSyncedUntrackedManifestPath(worktreePath)
  if (!manifestPath) {
    return
  }
  const byPath = new Map(entries.map((e) => [e.path, e]))
  const sorted = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path))
  await writeFile(manifestPath, JSON.stringify({ version: 2, entries: sorted })).catch(
    () => undefined
  )
}

export async function applyCrossHostWorktreeFileDelta(
  worktreePath: string,
  input: {
    fileDelta?: CrossHostGitFileDelta
    stagedPaths?: readonly string[]
    restoredStagedFromBundle: boolean
  }
): Promise<{ appliedWrites: number; appliedDeletes: number; appliedStagedPaths: number }> {
  const prevTargetSyncedUntracked = await readSyncedUntrackedManifest(worktreePath)
  const requestedDeletes = new Set<string>()
  let appliedDeletes = 0
  for (const rel of input.fileDelta?.deletes ?? []) {
    const safeRel = normalizeSafeRelativePath(rel)
    if (isExcludedCrossHostSyncPath(safeRel)) {
      continue
    }
    requestedDeletes.add(safeRel)
    await deleteSafeWorktreeFileNoSymlinks(worktreePath, safeRel)
    appliedDeletes += 1
  }

  let appliedWrites = 0
  const appliedWriteHashes = new Map<string, string>()
  for (const entry of input.fileDelta?.writes ?? []) {
    const safeRel = normalizeSafeRelativePath(entry.relativePath)
    if (isExcludedCrossHostSyncPath(safeRel)) {
      continue
    }
    const buf = Buffer.from(entry.contentBase64, 'base64')
    await writeSafeWorktreeFileNoSymlinks(worktreePath, safeRel, buf)
    appliedWriteHashes.set(safeRel, sha256Hex(buf))
    appliedWrites += 1
  }

  let appliedStagedPaths = 0
  if (!input.restoredStagedFromBundle && (input.stagedPaths?.length ?? 0) > 0) {
    const safeStaged = (input.stagedPaths ?? [])
      .map((rel) => normalizeSafeRelativePath(rel))
      .filter((rel) => !isExcludedCrossHostSyncPath(rel))
    if (
      safeStaged.length > 0 &&
      (await tryRunGit(worktreePath, ['add', '-A', '--', ...safeStaged])) !== null
    ) {
      appliedStagedPaths = safeStaged.length
    }
  } else if (input.restoredStagedFromBundle) {
    appliedStagedPaths = input.stagedPaths?.length ?? 0
  }

  const retainedModifiedEntries: SyncedUntrackedEntry[] = []
  for (const prev of prevTargetSyncedUntracked) {
    if (
      appliedWriteHashes.has(prev.path) ||
      requestedDeletes.has(prev.path) ||
      isExcludedCrossHostSyncPath(prev.path)
    ) {
      continue
    }
    const isNowTracked =
      (await tryRunGit(worktreePath, ['ls-files', '--error-unmatch', '--', prev.path])) !== null
    if (isNowTracked) {
      continue
    }
    const currentBytes = await readFile(resolve(worktreePath, prev.path)).catch(() => null)
    if (!currentBytes) {
      continue
    }
    if (sha256Hex(currentBytes) === prev.sha256) {
      if (await deleteSafeWorktreeFileNoSymlinks(worktreePath, prev.path)) {
        appliedDeletes += 1
      }
    } else {
      retainedModifiedEntries.push(prev)
    }
  }

  const nextSyncedUntracked: SyncedUntrackedEntry[] = [...retainedModifiedEntries]
  for (const [writtenRel, hash] of appliedWriteHashes) {
    const isTracked =
      (await tryRunGit(worktreePath, ['ls-files', '--error-unmatch', '--', writtenRel])) !== null
    if (!isTracked) {
      nextSyncedUntracked.push({ path: writtenRel, sha256: hash })
    }
  }
  await writeSyncedUntrackedManifest(worktreePath, nextSyncedUntracked)
  return { appliedWrites, appliedDeletes, appliedStagedPaths }
}
