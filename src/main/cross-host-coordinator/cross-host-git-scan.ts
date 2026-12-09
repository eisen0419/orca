import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, join, posix, resolve } from 'node:path'
import type { CrossHostGitFileWrite } from '../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import { readSyncedUntrackedManifest } from './cross-host-git-fs'
import {
  isExcludedCrossHostSyncPath,
  isUntrackedHeavyArtifactPath,
  normalizeSafeRelativePath,
  parsePorcelainStatusZ,
  runGit,
  tryRunGit,
  type GitStatusChange
} from './cross-host-git-helpers'

export type ScanLimits = {
  maxBytes: number
  singleFileMaxBytes: number
  maxWrites: number
}

export async function scanNonGitFolderWrites(
  folderPath: string,
  limits: ScanLimits
): Promise<{
  writes: CrossHostGitFileWrite[]
  skippedSecrets: string[]
  skippedOversized: string[]
}> {
  const writes: CrossHostGitFileWrite[] = []
  const skippedSecrets: string[] = []
  const skippedOversized: string[] = []
  let runningBytes = 0

  const walk = async (relDir: string): Promise<void> => {
    const absDir = relDir ? resolve(folderPath, relDir) : folderPath
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const relPath = relDir ? posix.join(relDir, entry.name) : entry.name
      if (isExcludedCrossHostSyncPath(relPath)) {
        if (entry.name.toLowerCase() !== 'claude.local.md' && entry.name !== '.git') {
          skippedSecrets.push(relPath)
        }
        continue
      }
      if (isUntrackedHeavyArtifactPath(relPath)) {
        skippedOversized.push(relPath)
        continue
      }
      const absEntry = resolve(folderPath, relPath)
      const st = await lstat(absEntry).catch(() => null)
      if (!st || st.isSymbolicLink()) {
        continue
      }
      if (st.isDirectory()) {
        if (await lstat(join(absEntry, '.git')).catch(() => null)) {
          skippedOversized.push(relPath)
          continue
        }
        await walk(relPath)
        continue
      }
      if (!st.isFile()) {
        continue
      }
      if (
        writes.length >= limits.maxWrites ||
        st.size > limits.singleFileMaxBytes ||
        runningBytes + st.size > limits.maxBytes
      ) {
        skippedOversized.push(relPath)
        continue
      }
      const content = await readFile(absEntry)
      runningBytes += content.byteLength
      writes.push({ relativePath: relPath, contentBase64: content.toString('base64') })
    }
  }

  await walk('')
  return { writes, skippedSecrets, skippedOversized }
}

export async function scanGitWorktreeFileDelta(args: {
  worktreePath: string
  headSha: string | null
  remoteUrl: string | null
  limits: ScanLimits
}): Promise<{
  writes: CrossHostGitFileWrite[]
  deletes: string[]
  stagedPaths: string[]
  skippedSecrets: string[]
  skippedOversized: string[]
}> {
  const { worktreePath, headSha, remoteUrl, limits } = args
  const writes: CrossHostGitFileWrite[] = []
  const deletes: string[] = []
  const stagedPaths: string[] = []
  const skippedSecrets: string[] = []
  const skippedOversized: string[] = []
  const seenPaths = new Set<string>()
  let runningBytes = 0

  // Pass 1 (-unormal) skips unignored dist/, node_modules/, *.app/, and nested git repos in O(1).
  const normalStatusRaw = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '-unormal'])
  const pass1Changes = parsePorcelainStatusZ(normalStatusRaw)
  const parsedChanges: GitStatusChange[] = []
  const expandableUntrackedDirs: string[] = []

  for (const change of pass1Changes) {
    if (change.untracked && change.path.endsWith('/')) {
      const safeDir = normalizeSafeRelativePath(change.path)
      if (isExcludedCrossHostSyncPath(change.path) || isExcludedCrossHostSyncPath(safeDir)) {
        if (basename(safeDir).toLowerCase() !== 'claude.local.md') {
          skippedSecrets.push(safeDir)
        }
        continue
      }
      if (isUntrackedHeavyArtifactPath(safeDir)) {
        skippedOversized.push(safeDir)
        continue
      }
      if (await lstat(join(resolve(worktreePath, safeDir), '.git')).catch(() => null)) {
        skippedOversized.push(safeDir)
        continue
      }
      expandableUntrackedDirs.push(`:(literal)${safeDir}`)
    } else {
      parsedChanges.push(change)
    }
  }

  for (let offset = 0; offset < expandableUntrackedDirs.length; offset += 64) {
    const dirBatch = expandableUntrackedDirs.slice(offset, offset + 64)
    const expandedRaw = await runGit(worktreePath, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
      '--',
      ...dirBatch
    ])
    for (const expanded of parsePorcelainStatusZ(expandedRaw)) {
      const safeExpanded = normalizeSafeRelativePath(expanded.path)
      if (isUntrackedHeavyArtifactPath(safeExpanded)) {
        skippedOversized.push(safeExpanded)
        continue
      }
      if (await lstat(join(resolve(worktreePath, safeExpanded), '.git')).catch(() => null)) {
        skippedOversized.push(safeExpanded)
        continue
      }
      parsedChanges.push(expanded)
    }
  }

  for (const change of parsedChanges) {
    const safeRel = normalizeSafeRelativePath(change.path)
    if (seenPaths.has(safeRel)) {
      continue
    }
    seenPaths.add(safeRel)
    if (isExcludedCrossHostSyncPath(change.path) || isExcludedCrossHostSyncPath(safeRel)) {
      if (basename(safeRel).toLowerCase() !== 'claude.local.md') {
        skippedSecrets.push(change.path)
      }
      continue
    }
    if (change.untracked && isUntrackedHeavyArtifactPath(safeRel)) {
      skippedOversized.push(safeRel)
      continue
    }
    const fullPath = resolve(worktreePath, safeRel)
    const stats = await lstat(fullPath).catch(() => null)
    if (!stats) {
      if (change.staged) {
        stagedPaths.push(safeRel)
      }
      if (change.deleted) {
        deletes.push(safeRel)
      }
      continue
    }
    if (!stats.isFile()) {
      if (stats.isDirectory() && (await lstat(join(fullPath, '.git')).catch(() => null))) {
        skippedOversized.push(safeRel)
      }
      continue
    }
    if (
      writes.length >= limits.maxWrites ||
      stats.size > limits.singleFileMaxBytes ||
      runningBytes + stats.size > limits.maxBytes
    ) {
      skippedOversized.push(safeRel)
      continue
    }
    if (change.staged) {
      stagedPaths.push(safeRel)
    }
    const content = await readFile(fullPath)
    runningBytes += content.byteLength
    writes.push({ relativePath: safeRel, contentBase64: content.toString('base64') })
  }

  if (!remoteUrl && headSha) {
    const trackedRaw = await tryRunGit(worktreePath, ['ls-files', '-z'])
    if (trackedRaw) {
      for (const rawTracked of trackedRaw.split('\0')) {
        if (!rawTracked) {
          continue
        }
        const safeRel = normalizeSafeRelativePath(rawTracked)
        if (seenPaths.has(safeRel)) {
          continue
        }
        seenPaths.add(safeRel)
        if (isExcludedCrossHostSyncPath(safeRel)) {
          if (basename(safeRel).toLowerCase() !== 'claude.local.md') {
            skippedSecrets.push(safeRel)
          }
          continue
        }
        const fullPath = resolve(worktreePath, safeRel)
        const stats = await lstat(fullPath).catch(() => null)
        if (!stats || !stats.isFile()) {
          continue
        }
        if (
          writes.length >= limits.maxWrites ||
          stats.size > limits.singleFileMaxBytes ||
          runningBytes + stats.size > limits.maxBytes
        ) {
          skippedOversized.push(safeRel)
          continue
        }
        const content = await readFile(fullPath)
        runningBytes += content.byteLength
        writes.push({ relativePath: safeRel, contentBase64: content.toString('base64') })
      }
    }
  }

  const prevInboundUntracked = await readSyncedUntrackedManifest(worktreePath)
  for (const prev of prevInboundUntracked) {
    if (seenPaths.has(prev.path) || isExcludedCrossHostSyncPath(prev.path)) {
      continue
    }
    if (await lstat(resolve(worktreePath, prev.path)).catch(() => null)) {
      continue
    }
    const trackedInHead =
      headSha !== null &&
      (await tryRunGit(worktreePath, ['cat-file', '-e', `${headSha}:${prev.path}`])) !== null
    if (!trackedInHead) {
      deletes.push(prev.path)
    }
  }

  return { writes, deletes, stagedPaths, skippedSecrets, skippedOversized }
}
