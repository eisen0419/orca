import { app } from 'electron'
import { join } from 'node:path'

export type CrossHostMacBuildErrorCode =
  | 'omarchy-unreachable'
  | 'patch-conflict'
  | 'download-failed'
  | 'build-failed'
  | 'codesign-failed'

export class CrossHostMacBuildError extends Error {
  readonly code: CrossHostMacBuildErrorCode

  constructor(code: CrossHostMacBuildErrorCode, message: string) {
    super(message)
    this.name = 'CrossHostMacBuildError'
    this.code = code
  }
}

export type CrossHostMacUpdaterConfig = {
  releaseDownloadBaseUrl: string
  upstreamRepoUrl: string
  patchRepoUrl: string
  patchBranch: string
  upstreamTagOverride: string | null
  omarchyHosts: readonly string[]
  stagingRootDir: string
}

const DEFAULT_RELEASE_DOWNLOAD_BASE_URL = 'https://github.com/stablyai/orca/releases/download'
const DEFAULT_UPSTREAM_REPO_URL = 'https://github.com/stablyai/orca.git'
const DEFAULT_PATCH_REPO_URL = 'https://github.com/eisen0419/orca.git'
const DEFAULT_PATCH_BRANCH = 'feat/cross-host-claude-picker'
const DEFAULT_OMARCHY_HOSTS = ['192.168.2.150', 'omarchy', '100.85.101.26'] as const

export function isCrossHostCustomMacUpdaterActive(): boolean {
  if (process.env.ORCA_CROSS_HOST_UPDATER_FORCE === '1') {
    return true
  }
  if (
    process.env.ORCA_DISABLE_CROSS_HOST_MAC_UPDATER === '1' ||
    Boolean(process.env.ORCA_VITEST_RUNTIME)
  ) {
    return false
  }
  return process.platform === 'darwin' && app.isPackaged
}

export function resolveCrossHostMacUpdaterConfig(): CrossHostMacUpdaterConfig {
  const rawHosts = process.env.ORCA_CROSS_HOST_OMARCHY_HOSTS?.trim()
  const omarchyHosts = rawHosts
    ? rawHosts
        .split(',')
        .map((host) => host.trim())
        .filter(Boolean)
    : DEFAULT_OMARCHY_HOSTS

  const stagingRootDir =
    process.env.ORCA_CROSS_HOST_STAGING_DIR?.trim() ||
    join(app.getPath('userData'), 'cross-host-staged-updates')

  return {
    releaseDownloadBaseUrl: (
      process.env.ORCA_CROSS_HOST_RELEASE_BASE_URL?.trim() || DEFAULT_RELEASE_DOWNLOAD_BASE_URL
    ).replace(/\/+$/, ''),
    upstreamRepoUrl:
      process.env.ORCA_CROSS_HOST_UPSTREAM_REPO_URL?.trim() || DEFAULT_UPSTREAM_REPO_URL,
    patchRepoUrl: process.env.ORCA_CROSS_HOST_PATCH_REPO_URL?.trim() || DEFAULT_PATCH_REPO_URL,
    patchBranch: process.env.ORCA_CROSS_HOST_PATCH_BRANCH?.trim() || DEFAULT_PATCH_BRANCH,
    upstreamTagOverride: process.env.ORCA_CROSS_HOST_UPSTREAM_TAG_OVERRIDE?.trim() || null,
    omarchyHosts: omarchyHosts.length > 0 ? omarchyHosts : DEFAULT_OMARCHY_HOSTS,
    stagingRootDir
  }
}

export function resolveInstalledMacAppBundlePath(execPath = process.execPath): string | null {
  const normalized = execPath.replaceAll('\\', '/')
  const markerIndex = normalized.indexOf('.app/Contents/')
  if (markerIndex <= 0) {
    return null
  }
  return normalized.slice(0, markerIndex + 4)
}

/**
 * Temporarily disables Electron's virtual `.asar` `node:fs` wrapper so raw archive files
 * (`app.asar`) can be inspected, opened, moved, or deleted as regular files on disk.
 */
export function withNoAsar<T>(operation: () => T): T {
  const previous = process.noAsar
  process.noAsar = true
  try {
    return operation()
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process, 'noAsar')
    } else {
      process.noAsar = previous
    }
  }
}
