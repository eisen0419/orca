import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, posix, resolve } from 'node:path'
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk'

/**
 * Host & nested-session environment variables that must never leak into spawned Claude processes.
 * Modeled after T3 Code's ClaudeHome sanitizer to prevent nested socket hijacking and Electron Node degradation.
 */
export const CLAUDE_NESTED_POLLUTION_ENV_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_PARENT_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  'ELECTRON_RUN_AS_NODE'
] as const

const AMBIENT_AUTH_AND_PROXY_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK'
] as const

export function canonicalizeClaudeConfigPath(dirPath: string): string {
  const trimmed = dirPath.trim()
  if (!trimmed) {
    return ''
  }
  try {
    return realpathSync(trimmed)
  } catch {
    return resolve(trimmed)
  }
}

export function claudeContinuationGroupKey(claudeConfigDir: string | null | undefined): string {
  const target = claudeConfigDir?.trim() || join(homedir(), '.claude')
  return `claude:home:${canonicalizeClaudeConfigPath(target)}`
}

export function isIsolatedClaudeConfigDir(
  claudeConfigDir: string | null | undefined,
  userHomeDir: string = homedir()
): boolean {
  const trimmed = claudeConfigDir?.trim()
  if (!trimmed) {
    return false
  }
  const defaultDir = canonicalizeClaudeConfigPath(join(userHomeDir, '.claude'))
  return canonicalizeClaudeConfigPath(trimmed) !== defaultDir
}

export function isSameClaudeContinuationGroup(
  recordConfigDir: string | null | undefined,
  launchConfigDir: string | null | undefined
): boolean {
  return claudeContinuationGroupKey(recordConfigDir) === claudeContinuationGroupKey(launchConfigDir)
}

export function resolveIsolatedClaudeSettingSources<T extends string>(
  defaultSources: readonly T[],
  claudeConfigDir: string | null | undefined,
  userHomeDir: string = homedir()
): T[] {
  if (!isIsolatedClaudeConfigDir(claudeConfigDir, userHomeDir)) {
    return [...defaultSources]
  }
  // Exclude 'user' (~/.claude/settings.json) for custom isolated profiles to block proxy/hook bleed.
  return defaultSources.filter((source) => source !== 'user')
}

export function sanitizeClaudeInheritedHostEnv(
  inheritedEnv: Readonly<Record<string, string>>,
  options?: { isolatedProfile?: boolean }
): Record<string, string> {
  const cleaned: Record<string, string> = { ...inheritedEnv }
  const deleteCaseInsensitive = (targetKey: string): void => {
    const upper = targetKey.toUpperCase()
    for (const existingKey of Object.keys(cleaned)) {
      if (existingKey.toUpperCase() === upper) {
        delete cleaned[existingKey]
      }
    }
  }
  for (const key of CLAUDE_NESTED_POLLUTION_ENV_VARS) {
    deleteCaseInsensitive(key)
  }
  if (options?.isolatedProfile) {
    for (const key of AMBIENT_AUTH_AND_PROXY_ENV_VARS) {
      deleteCaseInsensitive(key)
    }
  }
  return cleaned
}

const PROTECTED_SYSTEM_ROOTS = new Set([
  '/',
  '/users',
  '/home',
  '/root',
  '/system',
  '/applications',
  '/library',
  '/etc',
  '/private',
  '/private/etc',
  '/var',
  '/usr',
  '/bin',
  '/sbin',
  '/opt'
])

function tokenizeSimpleShellSegment(segment: string): string[] {
  const tokens: string[] = []
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(segment)) !== null) {
    const token = match[1] ?? match[2] ?? match[3] ?? ''
    if (token) {
      tokens.push(token)
    }
  }
  return tokens
}

function isCatastrophicRmTarget(
  rawArg: string,
  effectiveCwd: string,
  workspaceRoot: string,
  homePath: string
): string | null {
  const trimmed = rawArg.trim()
  if (!trimmed) {
    return null
  }
  if (
    trimmed === '/' ||
    trimmed === '/*' ||
    trimmed === '~' ||
    trimmed === '~/' ||
    trimmed === '~/*' ||
    trimmed === '$HOME' ||
    trimmed === '${HOME}' ||
    trimmed === '$HOME/' ||
    trimmed === '$HOME/*' ||
    trimmed === '${HOME}/*'
  ) {
    return `refusing catastrophic deletion target "${trimmed}"`
  }
  if (
    trimmed === '.' ||
    trimmed === './' ||
    trimmed === '*' ||
    trimmed === './*' ||
    trimmed === '..' ||
    trimmed === '../' ||
    trimmed === '../*'
  ) {
    return `refusing parent/current directory wipe target "${trimmed}"`
  }

  const withoutWildcard = trimmed.replace(/\/\*+$/, '') || '/'
  const referencesHomeExplicitly =
    withoutWildcard === '~' ||
    withoutWildcard.startsWith('~/') ||
    /^\$\{?HOME\}?(?=\/|$)/.test(withoutWildcard)
  const referencesParentTraversal = /(?:^|\/)\.\.(?:\/|$)/.test(withoutWildcard)
  const expanded =
    withoutWildcard === '~'
      ? homePath
      : withoutWildcard.startsWith('~/')
        ? join(homePath, withoutWildcard.slice(2))
        : withoutWildcard.replace(/^\$\{?HOME\}?(?=\/|$)/, homePath)

  const resolvedTarget = posix.normalize(
    (isAbsolute(expanded) ? expanded : resolve(effectiveCwd, expanded)).replace(/\\/g, '/')
  )
  const normalizedWorkspace = posix.normalize(resolve(workspaceRoot).replace(/\\/g, '/'))
  const normalizedHome = posix.normalize(resolve(homePath).replace(/\\/g, '/'))

  if (PROTECTED_SYSTEM_ROOTS.has(resolvedTarget.toLowerCase())) {
    return `refusing system root deletion target "${resolvedTarget}"`
  }
  if (
    PROTECTED_SYSTEM_ROOTS.has(posix.dirname(resolvedTarget).toLowerCase()) &&
    resolvedTarget !== normalizedWorkspace &&
    !resolvedTarget.startsWith('/tmp/') &&
    !resolvedTarget.startsWith('/var/folders/')
  ) {
    return `refusing top-level system directory deletion "${resolvedTarget}"`
  }
  if (resolvedTarget === normalizedHome) {
    return `refusing user home directory deletion "${resolvedTarget}"`
  }
  if (resolvedTarget === normalizedWorkspace) {
    return `refusing entire workspace root deletion "${resolvedTarget}"`
  }
  if (normalizedWorkspace.startsWith(`${resolvedTarget}/`)) {
    return `refusing ancestor directory deletion "${resolvedTarget}" above workspace`
  }
  if (
    (referencesHomeExplicitly || referencesParentTraversal) &&
    !resolvedTarget.startsWith(`${normalizedWorkspace}/`)
  ) {
    return `refusing out-of-workspace deletion target "${resolvedTarget}"`
  }
  return null
}

export function evaluateDangerousRmCommand(
  command: string,
  workspaceCwd: string = process.cwd(),
  homePath: string = homedir()
): { blocked: true; reason: string } | { blocked: false } {
  const normalizedCmd = command.trim()
  if (!normalizedCmd) {
    return { blocked: false }
  }
  const segments = normalizedCmd
    .replace(/[()]/g, ' ; ')
    .split(/&&|\|\||;|\||\n/)
    .map((s) => s.trim())
    .filter(Boolean)

  let currentCwd = resolve(workspaceCwd)

  for (const seg of segments) {
    const tokens = tokenizeSimpleShellSegment(seg)
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) {
      tokens.shift()
    }
    if (tokens.length === 0) {
      continue
    }
    const first = tokens[0]!
    if (first === 'sudo' || first === 'command' || first === 'env') {
      tokens.shift()
    }
    const prog = (tokens[0] ?? '').replace(/^.*\/(rm|rmdir)$/, '$1')
    if (prog === 'cd' && tokens[1]) {
      const nextDir = tokens[1] === '~' ? homePath : tokens[1].replace(/^~\//, `${homePath}/`)
      currentCwd = isAbsolute(nextDir) ? resolve(nextDir) : resolve(currentCwd, nextDir)
      continue
    }
    if (prog !== 'rm' && prog !== 'rmdir') {
      continue
    }
    let endOfFlags = false
    for (let i = 1; i < tokens.length; i += 1) {
      const arg = tokens[i]!
      if (!endOfFlags && arg === '--') {
        endOfFlags = true
        continue
      }
      if (!endOfFlags && arg.startsWith('-') && arg !== '-') {
        if (arg === '--no-preserve-root') {
          return {
            blocked: true,
            reason:
              'System safety policy blocked rm --no-preserve-root. This is an automatic runtime block (not a user rejection); do not attempt workarounds.'
          }
        }
        continue
      }
      const violation = isCatastrophicRmTarget(arg, currentCwd, workspaceCwd, homePath)
      if (violation) {
        return {
          blocked: true,
          reason: `System safety policy blocked destructive command (${violation}). This is an automatic runtime block (not a user rejection); do not split or rewrite scripts to bypass it.`
        }
      }
    }
  }
  return { blocked: false }
}

export function extractBashCommandFromToolInput(toolName: string, input: unknown): string | null {
  if (!input || typeof input !== 'object') {
    return null
  }
  const normalizedName = toolName.toLowerCase()
  if (normalizedName !== 'bash' && !normalizedName.endsWith('_bash') && normalizedName !== 'shell') {
    return null
  }
  const candidate = (input as { command?: unknown; cmd?: unknown }).command ?? (input as { cmd?: unknown }).cmd
  return typeof candidate === 'string' ? candidate : null
}

export function createDangerousRmPreToolUseHook(workspaceCwd: string = process.cwd()): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return {}
    }
    const command = extractBashCommandFromToolInput(input.tool_name, input.tool_input)
    if (!command) {
      return {}
    }
    const verdict = evaluateDangerousRmCommand(command, workspaceCwd)
    if (!verdict.blocked) {
      return {}
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: verdict.reason
      }
    }
  }
}
