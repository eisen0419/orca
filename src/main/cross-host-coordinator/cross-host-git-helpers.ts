import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 32 * 1024 * 1024
const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template'])
const UNTRACKED_HEAVY_DIR_NAMES = new Set([
  'node_modules',
  '.pnpm-store',
  'bower_components',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.cache',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  '.gradle',
  'pods',
  'deriveddata',
  'carthage',
  'cross-host-staged-updates',
  '.orca-cross-host'
])
const UNTRACKED_HEAVY_BINARY_EXTENSIONS = [
  '.asar',
  '.dmg',
  '.pkg',
  '.iso',
  '.qcow2',
  '.vmdk',
  '.safetensors',
  '.gguf',
  '.onnx'
]

export type GitStatusChange = {
  path: string
  deleted: boolean
  staged?: boolean
  untracked?: boolean
}

export function sanitizeGitRemoteUrl(remoteUrl: string | null | undefined): string | null {
  const trimmed = remoteUrl?.trim()
  if (!trimmed) {
    return null
  }
  if (!trimmed.includes('://')) {
    const withoutQuery = trimmed.split(/[?#]/)[0] ?? trimmed
    const scpWithPass = /^([^@:/]+):([^@]+)@([^@:/]+:[^@]+)$/.exec(withoutQuery)
    if (scpWithPass) {
      return `${scpWithPass[1]}@${scpWithPass[3]}`
    }
    return /^[^@:/]+@[^@:/]+:[^@]+$/.test(withoutQuery) || !withoutQuery.includes('@')
      ? withoutQuery
      : null
  }
  try {
    const parsed = new URL(trimmed)
    const isSshScheme = parsed.protocol === 'ssh:' || parsed.protocol === 'git+ssh:'
    let mutated = false
    if (!isSshScheme && parsed.username) {
      parsed.username = ''
      mutated = true
    }
    if (parsed.password) {
      parsed.password = ''
      mutated = true
    }
    if (parsed.search) {
      parsed.search = ''
      mutated = true
    }
    if (parsed.hash) {
      parsed.hash = ''
      mutated = true
    }
    return mutated ? parsed.toString() : trimmed
  } catch {
    return null
  }
}

export async function assertSafeWorktreePathNoSymlinks(
  worktreePath: string,
  safeRelativePath: string
): Promise<string> {
  const root = resolve(worktreePath)
  const targetFile = resolve(root, safeRelativePath)
  const rel = relative(root, targetFile)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Refusing out-of-worktree path: ${safeRelativePath}`)
  }
  const parts = safeRelativePath.split('/').filter(Boolean)
  let cur = root
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]!)
    const st = await lstat(cur).catch(() => null)
    if (st?.isSymbolicLink()) {
      throw new Error(`Refusing symlink traversal inside worktree: ${safeRelativePath}`)
    }
  }
  return targetFile
}

export function normalizeGitRemoteCanonicalKey(
  remoteUrl: string | null | undefined
): string | null {
  const trimmed = remoteUrl?.trim()
  if (!trimmed) {
    return null
  }
  const scpMatch = /^[^@]+@([^:]+):(.+)$/.exec(trimmed)
  if (scpMatch) {
    const host = scpMatch[1]?.toLowerCase() ?? ''
    const pathPart = (scpMatch[2] ?? '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
    return host && pathPart ? `${host}/${pathPart}` : null
  }
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    const pathPart = parsed.pathname.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
    return host && pathPart ? `${host}/${pathPart}` : null
  } catch {
    return null
  }
}

export function isExcludedCrossHostSyncPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  const name = (parts.at(-1) ?? '').toLowerCase()
  if (!name) {
    return true
  }
  if (
    name === 'claude.local.md' ||
    parts.includes('.git') ||
    parts.some((seg) => seg.toLowerCase() === '.orca-cross-host')
  ) {
    return true
  }
  if ((name === '.env' || name.startsWith('.env.')) && !SAFE_ENV_TEMPLATES.has(name)) {
    return true
  }
  if (name === '.npmrc' || name.endsWith('.pem') || name.endsWith('.key')) {
    return true
  }
  return false
}

export function isUntrackedHeavyArtifactPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0) {
    return false
  }
  for (const rawSeg of parts) {
    const seg = rawSeg.toLowerCase()
    if (
      UNTRACKED_HEAVY_DIR_NAMES.has(seg) ||
      seg.startsWith('dist-') ||
      seg.startsWith('out-') ||
      seg.endsWith('.app') ||
      seg.endsWith('.framework') ||
      seg.endsWith('.xcarchive') ||
      seg.endsWith('.dsym')
    ) {
      return true
    }
  }
  const leaf = (parts.at(-1) ?? '').toLowerCase()
  return UNTRACKED_HEAVY_BINARY_EXTENSIONS.some((ext) => leaf.endsWith(ext))
}

export function normalizeSafeRelativePath(relativePath: string): string {
  const normalized = posix.normalize(relativePath.replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '')
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    isAbsolute(relativePath)
  ) {
    throw new Error(`Unsafe relative path in cross-host sync: ${relativePath}`)
  }
  return normalized
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env
  })
  return stdout
}

export async function tryRunGit(
  cwd: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>
): Promise<string | null> {
  try {
    return await runGit(cwd, args, extraEnv)
  } catch {
    return null
  }
}

export function parsePorcelainStatusZ(raw: string): GitStatusChange[] {
  const tokens = raw.split('\0')
  const changes: GitStatusChange[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token || token.length < 4) {
      continue
    }
    const xy = token.slice(0, 2)
    const entryPath = token.slice(3)
    const staged = xy[0] !== ' ' && xy[0] !== '?' && xy[0] !== '!'
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const sourcePath = tokens[i + 1]
      if (sourcePath && xy.includes('R')) {
        changes.push({ path: sourcePath, deleted: true, staged })
      }
      i += 1
    }
    const deleted = xy[0] === 'D' || xy[1] === 'D'
    const untracked = xy === '??'
    changes.push({ path: entryPath, deleted, staged, untracked })
  }
  return changes
}
