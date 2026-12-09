import { randomUUID } from 'node:crypto'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  CROSS_HOST_GIT_BUNDLE_MAX_BYTES,
  type CrossHostGitBundleApplyResult,
  type CrossHostGitFileDelta,
  type CrossHostGitFileWrite
} from '../../shared/rpc-contract/cross-host/cross-host-git-bundle-params'
import {
  isExcludedCrossHostSyncPath,
  normalizeGitRemoteCanonicalKey,
  normalizeSafeRelativePath,
  parsePorcelainStatusZ,
  runGit,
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
  const insideWorkTree = (await tryRunGit(worktreePath, ['rev-parse', '--is-inside-work-tree']))?.trim()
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
  const remoteUrl =
    (await tryRunGit(worktreePath, ['remote', 'get-url', 'origin']))?.trim() ||
    (await tryRunGit(worktreePath, ['remote', 'get-url', 'upstream']))?.trim() ||
    null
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
    if (isExcludedCrossHostSyncPath(safeRel)) {
      if (basename(safeRel).toLowerCase() !== 'claude.local.md') {
        skippedSecrets.push(safeRel)
      }
      continue
    }
    if (change.staged) {
      stagedPaths.push(safeRel)
    }
    const fullPath = resolve(worktreePath, safeRel)
    if (change.deleted) {
      deletes.push(safeRel)
      continue
    }
    const stats = await lstat(fullPath).catch(() => null)
    if (!stats || !stats.isFile()) {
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

  let bundleBase64: string | null = null
  if (headSha) {
    const tempDir = await mkdtemp(join(tmpdir(), 'orca-git-handoff-'))
    const tempIndexPath = join(tempDir, 'index')
    const bundlePath = join(tempDir, 'snapshot.bundle')
    const tempRef = `refs/orca-handoff/${randomUUID()}`
    try {
      const realIndexRel = (await runGit(worktreePath, ['rev-parse', '--git-path', 'index'])).trim()
      await copyFile(resolve(worktreePath, realIndexRel), tempIndexPath).catch(() => undefined)
      const indexEnv = { GIT_INDEX_FILE: tempIndexPath }
      const authorEnv = {
        ...indexEnv,
        GIT_AUTHOR_NAME: 'Orca Sync',
        GIT_AUTHOR_EMAIL: 'sync@orca.local',
        GIT_COMMITTER_NAME: 'Orca Sync',
        GIT_COMMITTER_EMAIL: 'sync@orca.local'
      }

      // 3-State Step 1: Commit exact Staged Index state on top of HEAD without mutating user index.
      const stagedTreeSha = (await runGit(worktreePath, ['write-tree'], indexEnv)).trim()
      const stagedCommitSha = (
        await runGit(
          worktreePath,
          ['commit-tree', stagedTreeSha, '-p', headSha, '-m', 'orca-cross-host-staged'],
          authorEnv
        )
      ).trim()

      // 3-State Step 2: Stage working-tree writes/deletes into tempIndex and commit on top of stagedCommitSha.
      if (writes.length > 0) {
        await runGit(worktreePath, ['add', '--', ...writes.map((e) => e.relativePath)], indexEnv)
      }
      if (deletes.length > 0) {
        await runGit(worktreePath, ['rm', '--cached', '--ignore-unmatch', '--', ...deletes], indexEnv)
      }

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
        (await tryRunGit(worktreePath, ['for-each-ref', '--count=1', 'refs/remotes/origin']))?.trim()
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
  let appliedBundle = false
  let restoredStagedFromBundle = false
  if (input.bundleBase64) {
    const tempDir = await mkdtemp(join(tmpdir(), 'orca-git-apply-'))
    const bundlePath = join(tempDir, 'incoming.bundle')
    const incomingRef = `refs/orca-handoff/incoming-${randomUUID()}`
    try {
      await writeFile(bundlePath, Buffer.from(input.bundleBase64, 'base64'))
      if ((await tryRunGit(worktreePath, ['bundle', 'verify', bundlePath])) !== null) {
        const headLine = (await runGit(worktreePath, ['bundle', 'list-heads', bundlePath]))
          .trim()
          .split('\n')
          .at(0)
        const refName = headLine?.split(/\s+/).at(1)
        if (
          refName &&
          (await tryRunGit(worktreePath, ['fetch', bundlePath, `${refName}:${incomingRef}`])) !== null
        ) {
          const parent1 =
            (await tryRunGit(worktreePath, ['rev-parse', '--verify', `${incomingRef}^`]))?.trim() ??
            null
          const parent1Subject = parent1
            ? (await tryRunGit(worktreePath, ['log', '-1', '--format=%s', parent1]))?.trim()
            : null
          const isThreeState = parent1Subject === 'orca-cross-host-staged'
          const sourceHeadSha = isThreeState
            ? ((await tryRunGit(worktreePath, ['rev-parse', '--verify', `${incomingRef}^^`]))?.trim() ??
              parent1)
            : parent1
          const stagedCommitSha = isThreeState ? parent1 : null

          if (sourceHeadSha) {
            const currentHeadSha =
              (await tryRunGit(worktreePath, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? null
            if (currentHeadSha && currentHeadSha !== sourceHeadSha && !input.allowDivergedTarget) {
              const isFastForward =
                (await tryRunGit(worktreePath, [
                  'merge-base',
                  '--is-ancestor',
                  currentHeadSha,
                  sourceHeadSha
                ])) !== null
              if (!isFastForward) {
                throw new Error(
                  'Target branch has diverged local commits not present in source; reconcile or push before overwriting.'
                )
              }
            }
            const targetDirty = (
              await runGit(worktreePath, ['status', '--porcelain=v1', '-uno'])
            ).trim()
            if (!targetDirty) {
              await tryRunGit(worktreePath, ['reset', '--hard', sourceHeadSha])
            }
            if (stagedCommitSha) {
              restoredStagedFromBundle =
                (await tryRunGit(worktreePath, ['read-tree', stagedCommitSha])) !== null
            }
          }
          appliedBundle = true
        }
      }
    } finally {
      await tryRunGit(worktreePath, ['update-ref', '-d', incomingRef])
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const rootPrefix = `${resolve(worktreePath)}/`
  let appliedDeletes = 0
  for (const rel of input.fileDelta?.deletes ?? []) {
    const safeRel = normalizeSafeRelativePath(rel)
    if (isExcludedCrossHostSyncPath(safeRel)) {
      continue
    }
    const targetFile = resolve(worktreePath, safeRel)
    if (!targetFile.startsWith(rootPrefix)) {
      throw new Error(`Refusing out-of-worktree delete: ${safeRel}`)
    }
    await unlink(targetFile).catch(() => undefined)
    appliedDeletes += 1
  }

  let appliedWrites = 0
  for (const entry of input.fileDelta?.writes ?? []) {
    const safeRel = normalizeSafeRelativePath(entry.relativePath)
    if (isExcludedCrossHostSyncPath(safeRel)) {
      continue
    }
    const targetFile = resolve(worktreePath, safeRel)
    if (!targetFile.startsWith(rootPrefix)) {
      throw new Error(`Refusing out-of-worktree write: ${safeRel}`)
    }
    await mkdir(dirname(targetFile), { recursive: true })
    await writeFile(targetFile, Buffer.from(entry.contentBase64, 'base64'))
    appliedWrites += 1
  }

  let appliedStagedPaths = 0
  if (!restoredStagedFromBundle && (input.stagedPaths?.length ?? 0) > 0) {
    const safeStaged = (input.stagedPaths ?? [])
      .map((rel) => normalizeSafeRelativePath(rel))
      .filter((rel) => !isExcludedCrossHostSyncPath(rel))
    if (safeStaged.length > 0 && (await tryRunGit(worktreePath, ['add', '-A', '--', ...safeStaged])) !== null) {
      appliedStagedPaths = safeStaged.length
    }
  } else if (restoredStagedFromBundle) {
    appliedStagedPaths = input.stagedPaths?.length ?? 0
  }

  const headSha = (await tryRunGit(worktreePath, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? null
  return { appliedBundle, appliedWrites, appliedDeletes, appliedStagedPaths, headSha }
}
