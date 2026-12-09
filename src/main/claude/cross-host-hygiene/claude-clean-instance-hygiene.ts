import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export {
  createDangerousRmPreToolUseHook,
  evaluateDangerousRmCommand,
  extractBashCommandFromToolInput
} from './claude-dangerous-rm-guard'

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

export const AMBIENT_AUTH_AND_PROXY_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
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

export function isolatedAmbientEnvKeysToDelete(
  explicitOverlay: NodeJS.ProcessEnv | undefined,
  claudeConfigDir: string | null | undefined,
  userHomeDir: string = homedir()
): string[] {
  if (!isIsolatedClaudeConfigDir(claudeConfigDir, userHomeDir)) {
    return []
  }
  const explicitKeys = new Set(
    Object.entries(explicitOverlay ?? {})
      .filter(([, v]) => typeof v === 'string')
      .map(([k]) => k.toUpperCase())
  )
  return AMBIENT_AUTH_AND_PROXY_ENV_VARS.filter((key) => !explicitKeys.has(key))
}

export function stripLeakedAmbientAuthOnIsolatedEnv(
  finalEnv: Record<string, string>,
  inheritedEnv: NodeJS.ProcessEnv,
  explicitOverlay: NodeJS.ProcessEnv | undefined,
  claudeConfigDirOverride?: string | null,
  userHomeDir: string = homedir()
): Record<string, string> {
  const targetDir = claudeConfigDirOverride ?? finalEnv.CLAUDE_CONFIG_DIR
  const keysToDelete = isolatedAmbientEnvKeysToDelete(explicitOverlay, targetDir, userHomeDir)
  if (keysToDelete.length === 0) {
    return finalEnv
  }
  const inheritedUpper = new Map<string, string>()
  for (const [k, v] of Object.entries(inheritedEnv)) {
    if (typeof v === 'string') {
      inheritedUpper.set(k.toUpperCase(), v)
    }
  }
  const blocked = new Set(keysToDelete.map((k) => k.toUpperCase()))
  for (const existingKey of Object.keys(finalEnv)) {
    const upper = existingKey.toUpperCase()
    if (!blocked.has(upper)) {
      continue
    }
    const inheritedVal = inheritedUpper.get(upper)
    if (inheritedVal === undefined || finalEnv[existingKey] === inheritedVal) {
      delete finalEnv[existingKey]
    }
  }
  return finalEnv
}
