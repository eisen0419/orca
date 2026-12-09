import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  CROSS_HOST_GIT_BUNDLE_MAX_BYTES,
  CROSS_HOST_MAX_FILE_WRITES,
  CROSS_HOST_SINGLE_FILE_MAX_BYTES,
  type CrossHostGitDeltaEntry,
  type CrossHostGitDeltaResult
} from '../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  isExcludedCrossHostSyncPath,
  isUntrackedHeavyArtifactPath,
  normalizeSafeRelativePath,
  tryRunGit
} from './cross-host-git-helpers'
import { scanGitWorktreeFileDelta, scanNonGitFolderWrites } from './cross-host-git-scan'

function sha256HexFromBase64(contentBase64: string): { sha256: string; size: number } {
  const bytes = Buffer.from(contentBase64, 'base64')
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.byteLength
  }
}

export async function scanCrossHostLocalDelta(
  worktreePath: string,
  options?: {
    knownHashes?: Readonly<Record<string, string>>
    baselinePaths?: readonly string[]
    maxBytes?: number
    singleFileMaxBytes?: number
  }
): Promise<CrossHostGitDeltaResult> {
  const maxBytes = options?.maxBytes ?? CROSS_HOST_GIT_BUNDLE_MAX_BYTES
  const singleFileMaxBytes = Math.min(
    maxBytes,
    options?.singleFileMaxBytes ?? CROSS_HOST_SINGLE_FILE_MAX_BYTES
  )
  const knownHashes = options?.knownHashes ?? {}
  const insideWorkTree = (
    await tryRunGit(worktreePath, ['rev-parse', '--is-inside-work-tree'])
  )?.trim()

  const entriesByPath = new Map<string, CrossHostGitDeltaEntry>()
  const deletedSet = new Set<string>()
  let headSha: string | null = null
  let branch: string | null = null

  if (insideWorkTree !== 'true') {
    const folderScan = await scanNonGitFolderWrites(worktreePath, {
      maxBytes,
      singleFileMaxBytes,
      maxWrites: CROSS_HOST_MAX_FILE_WRITES
    })
    for (const write of folderScan.writes) {
      const { sha256, size } = sha256HexFromBase64(write.contentBase64)
      entriesByPath.set(write.relativePath, {
        relativePath: write.relativePath,
        sha256,
        size,
        ...(knownHashes[write.relativePath] === sha256
          ? {}
          : { contentBase64: write.contentBase64 })
      })
    }
  } else {
    headSha = (await tryRunGit(worktreePath, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? null
    branch =
      (await tryRunGit(worktreePath, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim() || null
    const rawRemoteUrl =
      (await tryRunGit(worktreePath, ['remote', 'get-url', 'origin']))?.trim() ||
      (await tryRunGit(worktreePath, ['remote', 'get-url', 'upstream']))?.trim() ||
      null
    const scanned = await scanGitWorktreeFileDelta({
      worktreePath,
      headSha,
      remoteUrl: rawRemoteUrl,
      limits: {
        maxBytes,
        singleFileMaxBytes,
        maxWrites: CROSS_HOST_MAX_FILE_WRITES
      }
    })
    for (const write of scanned.writes) {
      const { sha256, size } = sha256HexFromBase64(write.contentBase64)
      entriesByPath.set(write.relativePath, {
        relativePath: write.relativePath,
        sha256,
        size,
        ...(knownHashes[write.relativePath] === sha256
          ? {}
          : { contentBase64: write.contentBase64 })
      })
    }
    for (const deleted of scanned.deletes) {
      deletedSet.add(deleted)
    }
  }

  for (const rawBaselinePath of options?.baselinePaths ?? []) {
    let safeRel: string
    try {
      safeRel = normalizeSafeRelativePath(rawBaselinePath)
    } catch {
      continue
    }
    if (
      !safeRel ||
      entriesByPath.has(safeRel) ||
      deletedSet.has(safeRel) ||
      isExcludedCrossHostSyncPath(safeRel) ||
      isUntrackedHeavyArtifactPath(safeRel)
    ) {
      continue
    }
    const fullPath = resolve(worktreePath, safeRel)
    const st = await lstat(fullPath).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      deletedSet.add(safeRel)
      continue
    }
    if (st.size > singleFileMaxBytes) {
      continue
    }
    const content = await readFile(fullPath).catch(() => null)
    if (!content) {
      deletedSet.add(safeRel)
      continue
    }
    const sha256 = createHash('sha256').update(content).digest('hex')
    entriesByPath.set(safeRel, {
      relativePath: safeRel,
      sha256,
      size: content.byteLength,
      ...(knownHashes[safeRel] === sha256 ? {} : { contentBase64: content.toString('base64') })
    })
  }

  return {
    headSha,
    branch,
    entries: [...entriesByPath.values()],
    deletedPaths: [...deletedSet]
  }
}
