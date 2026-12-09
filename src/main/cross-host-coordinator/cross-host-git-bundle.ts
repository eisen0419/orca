import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  CROSS_HOST_GIT_BUNDLE_MAX_BYTES,
  type CrossHostGitBundleApplyResult,
  type CrossHostGitFileDelta,
  type CrossHostGitFileWrite
} from '../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  applyCrossHostWorktreeFileDelta,
  readSyncedUntrackedManifest,
  STAGED_LAYER_TRAILER
} from './cross-host-git-fs'
import {
  purgeExcludedStagedIndexPaths,
  unpackCrossHostIncomingBundle
} from './cross-host-git-unpack'
import {
  isExcludedCrossHostSyncPath,
  normalizeGitRemoteCanonicalKey,
  normalizeSafeRelativePath,
  parsePorcelainStatusZ,
  runGit,
  sanitizeGitRemoteUrl,
  tryRunGit
} from './cross-host-git-helpers'

export { isExcludedCrossHostSyncPath, normalizeGitRemoteCanonicalKey }

export type LocalGitSnapshotOutput = {
  canonicalKey: string | null
  remoteUrl: string | null
  branch: string | null
  headSha: string | null
  bundleBase64: string | null
  fileDelta: CrossHostGitFileDelta
  stagedPaths: string[]
  skippedSecrets: string[]
}

/**
 * Snapshot a local Git worktree without mutating its index, working tree, or branch HEAD.
 * Uses a temporary GIT_INDEX_FILE (modeled after T3 Code's HandoffGit) to capture both
 * unpushed commits and uncommitted working-tree state within a strict byte budget.
 */
export async function createCrossHostGitSnapshot(
  worktreePath: string,
  options?: { maxBytes?: number }
): Promise<LocalGitSnapshotOutput> {
  const maxBytes = options?.maxBytes ?? CROSS_HOST_GIT_BUNDLE_MAX_BYTES
  const insideWorkTree = (
    await tryRunGit(worktreePath, ['rev-parse', '--is-inside-work-tree'])
  )?.trim()
  if (insideWorkTree !== 'true') {
    return {
      canonicalKey: null,
      remoteUrl: null,
      branch: null,
      headSha: null,
      bundleBase64: null,
      fileDelta: { writes: [], deletes: [] },
      stagedPaths: [],
      skippedSecrets: []
    }
  }

  const headSha = (await tryRunGit(worktreePath, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? null
  const branch =
    (await tryRunGit(worktreePath, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim() || null
  const rawRemoteUrl =
    (await tryRunGit(worktreePath, ['remote', 'get-url', 'origin']))?.trim() ||
    (await tryRunGit(worktreePath, ['remote', 'get-url', 'upstream']))?.trim() ||
    null
  const remoteUrl = sanitizeGitRemoteUrl(rawRemoteUrl)
  const canonicalKey = normalizeGitRemoteCanonicalKey(remoteUrl)

  const statusRaw = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '-uall'])
  const parsedChanges = parsePorcelainStatusZ(statusRaw)

  const writes: CrossHostGitFileWrite[] = []
  const deletes: string[] = []
  const stagedPaths: string[] = []
  const skippedSecrets: string[] = []
  const seenPaths = new Set<string>()
  let runningBytes = 0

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
    if (change.staged) {
      stagedPaths.push(safeRel)
    }
    const fullPath = resolve(worktreePath, safeRel)
    const stats = await lstat(fullPath).catch(() => null)
    if (!stats) {
      if (change.deleted) {
        deletes.push(safeRel)
      }
      continue
    }
    if (!stats.isFile()) {
      continue
    }
    if (runningBytes + stats.size > maxBytes) {
      throw new Error(
        `Local uncommitted snapshot exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB (${safeRel})`
      )
    }
    const content = await readFile(fullPath)
    runningBytes += content.byteLength
    writes.push({ relativePath: safeRel, contentBase64: content.toString('base64') })
  }

  // Only propagate deletions for untracked files that were actually written onto THIS worktree by a prior inbound apply.
  const prevInboundUntracked = await readSyncedUntrackedManifest(worktreePath)
  for (const prev of prevInboundUntracked) {
    if (seenPaths.has(prev.path) || isExcludedCrossHostSyncPath(prev.path)) {
      continue
    }
    const stillExists = await lstat(resolve(worktreePath, prev.path)).catch(() => null)
    if (stillExists) {
      continue
    }
    const trackedInHead =
      headSha !== null &&
      (await tryRunGit(worktreePath, ['cat-file', '-e', `${headSha}:${prev.path}`])) !== null
    if (!trackedInHead) {
      deletes.push(prev.path)
    }
  }

  let bundleBase64: string | null = null
  if (headSha) {
    const tempDir = await mkdtemp(join(tmpdir(), 'orca-git-handoff-'))
    const tempIndexPath = join(tempDir, 'index')
    const bundlePath = join(tempDir, 'snapshot.bundle')
    const tempRef = `refs/orca-handoff/${randomUUID()}`
    try {
      const realIndexRel = (await runGit(worktreePath, ['rev-parse', '--git-path', 'index'])).trim()
      const indexEnv = { GIT_INDEX_FILE: tempIndexPath }
      const copiedIndex = await copyFile(resolve(worktreePath, realIndexRel), tempIndexPath)
        .then(() => true)
        .catch(() => false)
      if (!copiedIndex) {
        await runGit(worktreePath, ['read-tree', headSha], indexEnv)
      }
      const authorEnv = {
        ...indexEnv,
        GIT_AUTHOR_NAME: 'Orca Sync',
        GIT_AUTHOR_EMAIL: 'sync@orca.local',
        GIT_COMMITTER_NAME: 'Orca Sync',
        GIT_COMMITTER_EMAIL: 'sync@orca.local'
      }

      await purgeExcludedStagedIndexPaths(worktreePath, headSha, indexEnv)
      // 3-State Step 1: Commit sanitized Staged Index state on top of HEAD without mutating user index.
      const stagedTreeSha = (await runGit(worktreePath, ['write-tree'], indexEnv)).trim()
      const stagedCommitSha = (
        await runGit(
          worktreePath,
          [
            'commit-tree',
            stagedTreeSha,
            '-p',
            headSha,
            '-m',
            `orca-cross-host-staged\n\n${STAGED_LAYER_TRAILER}`
          ],
          authorEnv
        )
      ).trim()

      // 3-State Step 2: Stage working-tree writes/deletes using :(literal) pathspecs so '*'/'?' never re-stage secrets.
      if (writes.length > 0) {
        await runGit(
          worktreePath,
          ['add', '--', ...writes.map((e) => `:(literal)${e.relativePath}`)],
          indexEnv
        )
      }
      if (deletes.length > 0) {
        await runGit(
          worktreePath,
          ['rm', '--cached', '--ignore-unmatch', '--', ...deletes.map((p) => `:(literal)${p}`)],
          indexEnv
        )
      }
      await purgeExcludedStagedIndexPaths(worktreePath, headSha, indexEnv)

      const treeSha = (await runGit(worktreePath, ['write-tree'], indexEnv)).trim()
      const commitSha = (
        await runGit(
          worktreePath,
          ['commit-tree', treeSha, '-p', stagedCommitSha, '-m', 'orca-cross-host-snapshot'],
          authorEnv
        )
      ).trim()

      await runGit(worktreePath, ['update-ref', tempRef, commitSha])
      const hasOriginRefs = Boolean(
        (
          await tryRunGit(worktreePath, ['for-each-ref', '--count=1', 'refs/remotes/origin'])
        )?.trim()
      )
      const bundleArgs = hasOriginRefs
        ? ['bundle', 'create', bundlePath, tempRef, '--not', '--remotes=origin']
        : ['bundle', 'create', bundlePath, tempRef]
      if ((await tryRunGit(worktreePath, bundleArgs)) !== null) {
        const bundleStats = await lstat(bundlePath).catch(() => null)
        if (bundleStats && bundleStats.size > 0 && bundleStats.size <= maxBytes) {
          bundleBase64 = (await readFile(bundlePath)).toString('base64')
        }
      }
    } finally {
      await tryRunGit(worktreePath, ['update-ref', '-d', tempRef])
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  return {
    canonicalKey,
    remoteUrl,
    branch,
    headSha,
    bundleBase64,
    fileDelta: { writes, deletes },
    stagedPaths,
    skippedSecrets
  }
}

export async function applyCrossHostGitSnapshot(
  worktreePath: string,
  input: {
    bundleBase64?: string | null
    branch?: string | null
    headSha?: string | null
    fileDelta?: CrossHostGitFileDelta
    stagedPaths?: readonly string[]
    allowDivergedTarget?: boolean
  }
): Promise<CrossHostGitBundleApplyResult> {
  const unpacked = input.bundleBase64
    ? await unpackCrossHostIncomingBundle(
        worktreePath,
        input.bundleBase64,
        input.headSha,
        input.allowDivergedTarget
      )
    : { appliedBundle: false, restoredStagedFromBundle: false }

  const { appliedWrites, appliedDeletes, appliedStagedPaths } =
    await applyCrossHostWorktreeFileDelta(worktreePath, {
      fileDelta: input.fileDelta,
      stagedPaths: input.stagedPaths,
      restoredStagedFromBundle: unpacked.restoredStagedFromBundle
    })

  const headSha = (await tryRunGit(worktreePath, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? null
  return {
    appliedBundle: unpacked.appliedBundle,
    appliedWrites,
    appliedDeletes,
    appliedStagedPaths,
    headSha
  }
}
