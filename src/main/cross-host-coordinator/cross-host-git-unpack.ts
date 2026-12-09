import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STAGED_LAYER_TRAILER } from './cross-host-git-fs'
import { isExcludedCrossHostSyncPath, runGit, tryRunGit } from './cross-host-git-helpers'

export async function purgeExcludedStagedIndexPaths(
  worktreePath: string,
  headSha: string,
  indexEnv: Readonly<Record<string, string>>
): Promise<void> {
  const stagedRaw = await runGit(
    worktreePath,
    ['diff', '--cached', '--name-only', '-z', headSha],
    indexEnv
  )
  const secretLiteralSpecs = stagedRaw
    .split('\0')
    .filter(Boolean)
    .filter((rawPath) => isExcludedCrossHostSyncPath(rawPath))
    .map((rawPath) => `:(literal)${rawPath}`)
  if (secretLiteralSpecs.length === 0) {
    return
  }
  await runGit(worktreePath, ['reset', '-q', headSha, '--', ...secretLiteralSpecs], indexEnv)
  const afterRaw = await runGit(
    worktreePath,
    ['diff', '--cached', '--name-only', '-z', headSha],
    indexEnv
  )
  const remaining = afterRaw
    .split('\0')
    .filter(Boolean)
    .filter((rawPath) => isExcludedCrossHostSyncPath(rawPath))
  if (remaining.length > 0) {
    throw new Error(`Failed to purge staged secret paths from snapshot index: ${remaining[0]}`)
  }
}

export async function unpackCrossHostIncomingBundle(
  worktreePath: string,
  bundleBase64: string,
  expectedHeadSha?: string | null,
  allowDivergedTarget?: boolean
): Promise<{ appliedBundle: boolean; restoredStagedFromBundle: boolean }> {
  let appliedBundle = false
  let restoredStagedFromBundle = false
  const tempDir = await mkdtemp(join(tmpdir(), 'orca-git-apply-'))
  const bundlePath = join(tempDir, 'incoming.bundle')
  const incomingRef = `refs/orca-handoff/incoming-${randomUUID()}`
  try {
    await writeFile(bundlePath, Buffer.from(bundleBase64, 'base64'))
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
        const parent2 =
          (await tryRunGit(worktreePath, ['rev-parse', '--verify', `${incomingRef}^^`]))?.trim() ??
          null
        const parent1Body = parent1
          ? (await tryRunGit(worktreePath, ['log', '-1', '--format=%B', parent1]))?.trim()
          : null
        const isLegacyStagedMsg =
          parent1Body === 'orca-cross-host-staged' || parent1Body === 'Orca-Cross-Host-Staged-Index'
        const isThreeState = Boolean(
          parent1 &&
          (parent1Body?.includes(STAGED_LAYER_TRAILER) ||
            (expectedHeadSha && parent2 === expectedHeadSha && parent1 !== expectedHeadSha) ||
            (isLegacyStagedMsg &&
              parent2 !== null &&
              (!expectedHeadSha || parent2 === expectedHeadSha)))
        )
        const sourceHeadSha = isThreeState ? (parent2 ?? parent1) : parent1
        const stagedCommitSha = isThreeState ? parent1 : null
        if (sourceHeadSha) {
          const currentHeadSha =
            (await tryRunGit(worktreePath, ['rev-parse', '--verify', 'HEAD']))?.trim() ?? null
          if (currentHeadSha && currentHeadSha !== sourceHeadSha && !allowDivergedTarget) {
            const ff =
              (await tryRunGit(worktreePath, [
                'merge-base',
                '--is-ancestor',
                currentHeadSha,
                sourceHeadSha
              ])) !== null
            if (!ff) {
              throw new Error(
                'Target branch has diverged local commits not present in source; reconcile or push before overwriting.'
              )
            }
          }
          const dirty = (await runGit(worktreePath, ['status', '--porcelain=v1', '-uno'])).trim()
          if (!dirty) {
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
  return { appliedBundle, restoredStagedFromBundle }
}
