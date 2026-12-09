import * as z from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { WorktreeSelector } from '../workspaces/worktree-query-params'

export const CROSS_HOST_GIT_BUNDLE_MAX_BYTES = 50 * 1024 * 1024
export const CROSS_HOST_SINGLE_FILE_MAX_BYTES = 5 * 1024 * 1024
export const CROSS_HOST_MAX_FILE_WRITES = 2048

export const CrossHostGitFileWriteSchema = lazyZodSchema(() =>
  z
    .object({
      relativePath: z.string().min(1).max(4096),
      contentBase64: z.string()
    })
    .strict()
)

export const CrossHostGitFileDeltaSchema = lazyZodSchema(() =>
  z
    .object({
      writes: z.array(CrossHostGitFileWriteSchema).max(4096),
      deletes: z.array(z.string().min(1).max(4096)).max(4096)
    })
    .strict()
)

export const CrossHostGitBundleSnapshotParams = lazyZodSchema(() =>
  WorktreeSelector.extend({
    maxBytes: z.number().int().positive().max(CROSS_HOST_GIT_BUNDLE_MAX_BYTES).optional()
  }).strict()
)

export const CrossHostGitBundleApplyParams = lazyZodSchema(() =>
  WorktreeSelector.extend({
    bundleBase64: z.string().nullable().optional(),
    branch: z.string().min(1).max(512).nullable().optional(),
    headSha: z.string().min(4).max(128).nullable().optional(),
    fileDelta: CrossHostGitFileDeltaSchema.optional(),
    stagedPaths: z.array(z.string().min(1).max(4096)).max(4096).optional(),
    allowDivergedTarget: z.boolean().optional()
  }).strict()
)

export const CrossHostGitDeltaParams = lazyZodSchema(() =>
  WorktreeSelector.extend({
    knownHashes: z.record(z.string(), z.string().max(128)).optional(),
    baselinePaths: z.array(z.string().min(1).max(4096)).max(4096).optional(),
    maxBytes: z.number().int().positive().max(CROSS_HOST_GIT_BUNDLE_MAX_BYTES).optional()
  }).strict()
)

export type CrossHostGitFileWrite = {
  relativePath: string
  contentBase64: string
}

export type CrossHostGitFileDelta = {
  writes: CrossHostGitFileWrite[]
  deletes: string[]
}

export type CrossHostGitBundleSnapshotResult = {
  worktreeId: string
  worktreePath: string
  worktreeDisplayName: string
  isMainWorktree: boolean
  repoId: string
  repoDisplayName: string
  canonicalKey: string | null
  remoteUrl: string | null
  branch: string | null
  headSha: string | null
  bundleBase64: string | null
  fileDelta: CrossHostGitFileDelta
  stagedPaths?: string[]
  skippedSecrets: string[]
  skippedOversized?: string[]
}

export type CrossHostGitBundleApplyResult = {
  appliedBundle: boolean
  appliedWrites: number
  appliedDeletes: number
  appliedStagedPaths?: number
  headSha: string | null
}

export type CrossHostGitDeltaEntry = {
  relativePath: string
  sha256: string
  size: number
  contentBase64?: string
}

export type CrossHostGitDeltaResult = {
  headSha: string | null
  branch: string | null
  entries: CrossHostGitDeltaEntry[]
  deletedPaths: string[]
}
