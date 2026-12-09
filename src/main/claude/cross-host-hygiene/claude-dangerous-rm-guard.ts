import { homedir } from 'node:os'
import { isAbsolute, join, posix, resolve } from 'node:path'
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk'
import {
  extractCommandSubstitutions,
  splitTopLevelShellSegments,
  tokenizeShellSegment,
  unwrapCompoundGroupBody,
  type ShellToken
} from './claude-shell-command-tokens'

const PROTECTED_SYSTEM_ROOTS = new Set(
  '/ /users /home /root /system /applications /library /etc /private /private/etc /var /usr /bin /sbin /opt'.split(
    ' '
  )
)
const SUDO_ARG_FLAGS = new Set(['-C', '-D', '-g', '-h', '-p', '-R', '-r', '-T', '-U', '-u'])
const TIME_ARG_FLAGS = new Set(['-f', '--format', '-o', '--output'])
const NICE_ARG_FLAGS = new Set(['-n', '--adjustment'])

function consumeFlagLoop(tokens: ShellToken[], argFlags: ReadonlySet<string>): void {
  while (tokens.length > 0 && tokens[0]!.value.startsWith('-')) {
    const flag = tokens.shift()!.value
    if (flag === '--') {
      break
    }
    if (argFlags.has(flag) && tokens.length > 0) {
      tokens.shift()
    }
  }
}

function expandDirToken(tok: ShellToken, homePath: string): string {
  if (tok.leadingTilde) {
    return tok.value === '~' ? homePath : join(homePath, tok.value.slice(2))
  }
  if (tok.leadingHomeVar) {
    return tok.value.replace(/^\$\{?HOME\}?(?=\/|$)/, homePath)
  }
  return tok.value
}

function stripLeadingCommandWrappers(
  tokens: ShellToken[],
  currentCwd: string,
  homePath: string
): { cwd: string; inertLookup: boolean } {
  let cwd = currentCwd
  while (tokens.length > 0) {
    const head = tokens[0]!.value
    if (head === '!' || head === '{' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      tokens.shift()
      continue
    }
    const base = head.replace(/^.*\//, '')
    if (base === 'sudo') {
      tokens.shift()
      consumeFlagLoop(tokens, SUDO_ARG_FLAGS)
      continue
    }
    if (base === 'env') {
      tokens.shift()
      while (tokens.length > 0) {
        const next = tokens[0]!.value
        if (next === '--') {
          tokens.shift()
          break
        }
        if (
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(next) ||
          next === '-i' ||
          next === '-0' ||
          next === '-v' ||
          next === '--ignore-environment'
        ) {
          tokens.shift()
          continue
        }
        if (
          (next === '-u' || next === '--unset' || next === '-S' || next === '--split-string') &&
          tokens.length > 1
        ) {
          tokens.splice(0, 2)
          continue
        }
        if ((next === '-C' || next === '--chdir') && tokens.length > 1) {
          const dirArg = expandDirToken(tokens[1]!, homePath)
          cwd = isAbsolute(dirArg) ? resolve(dirArg) : resolve(cwd, dirArg)
          tokens.splice(0, 2)
          continue
        }
        break
      }
      continue
    }
    if (base === 'time' || base === 'nice') {
      tokens.shift()
      consumeFlagLoop(tokens, base === 'time' ? TIME_ARG_FLAGS : NICE_ARG_FLAGS)
      continue
    }
    if (base === 'command') {
      tokens.shift()
      while (tokens.length > 0 && tokens[0]!.value.startsWith('-')) {
        const flag = tokens.shift()!.value
        if (flag === '--') {
          break
        }
        if (flag.includes('v') || flag.includes('V')) {
          return { cwd, inertLookup: true }
        }
      }
      continue
    }
    if (base === 'builtin' || base === 'nohup') {
      tokens.shift()
      if (tokens[0]?.value === '--') {
        tokens.shift()
      }
      continue
    }
    break
  }
  return { cwd, inertLookup: false }
}

function isCatastrophicRmTarget(
  tok: ShellToken,
  effectiveCwd: string,
  workspaceRoot: string,
  homePath: string
): string | null {
  const trimmed = tok.value.trim()
  if (!trimmed) {
    return null
  }
  if (tok.hasCommandSubstitution) {
    return `refusing dynamic command-substitution deletion target "${trimmed}"`
  }
  if (trimmed === '/' || (trimmed === '/*' && tok.hasUnquotedWildcard)) {
    return `refusing catastrophic deletion target "${trimmed}"`
  }
  if (
    (tok.leadingTilde && /^~(?:\/\*?)?$/.test(trimmed)) ||
    (tok.leadingHomeVar && /^\$\{?HOME\}?(?:\/\*?)?$/.test(trimmed))
  ) {
    return `refusing catastrophic deletion target "${trimmed}"`
  }
  if (
    trimmed === '.' ||
    trimmed === './' ||
    trimmed === '..' ||
    trimmed === '../' ||
    (tok.hasUnquotedWildcard && (trimmed === '*' || trimmed === './*' || trimmed === '../*'))
  ) {
    return `refusing parent/current directory wipe target "${trimmed}"`
  }
  const strippedWildcard = tok.hasUnquotedWildcard ? trimmed.replace(/\/\*+$/, '') || '/' : trimmed
  const referencesParentTraversal = /(?:^|\/)\.\.(?:\/|$)/.test(strippedWildcard)
  const expanded = tok.leadingTilde
    ? strippedWildcard === '~'
      ? homePath
      : join(homePath, strippedWildcard.slice(2))
    : tok.leadingHomeVar
      ? strippedWildcard.replace(/^\$\{?HOME\}?(?=\/|$)/, homePath)
      : strippedWildcard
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
    (tok.leadingTilde || tok.leadingHomeVar || referencesParentTraversal) &&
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
  for (const sub of extractCommandSubstitutions(normalizedCmd)) {
    const subVerdict = evaluateDangerousRmCommand(sub, workspaceCwd, homePath)
    if (subVerdict.blocked) {
      return subVerdict
    }
  }
  let currentCwd = resolve(workspaceCwd)
  for (const seg of splitTopLevelShellSegments(normalizedCmd)) {
    const groupBody = unwrapCompoundGroupBody(seg)
    if (groupBody !== null) {
      const innerVerdict = evaluateDangerousRmCommand(groupBody, currentCwd, homePath)
      if (innerVerdict.blocked) {
        return innerVerdict
      }
      continue
    }
    const tokens = tokenizeShellSegment(seg)
    if (tokens[0]?.value === '!') {
      tokens.shift()
    }
    const unwrapped = stripLeadingCommandWrappers(tokens, currentCwd, homePath)
    currentCwd = unwrapped.cwd
    if (unwrapped.inertLookup || tokens.length === 0) {
      continue
    }
    const prog = (tokens[0]?.value ?? '').replace(/^.*\/(rm|rmdir)$/, '$1')
    if (prog === 'cd' && tokens[1]) {
      const nextDir = expandDirToken(tokens[1], homePath)
      currentCwd = isAbsolute(nextDir) ? resolve(nextDir) : resolve(currentCwd, nextDir)
      continue
    }
    if (prog !== 'rm' && prog !== 'rmdir') {
      continue
    }
    let endOfFlags = false
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!
      if (!endOfFlags && tok.value === '--') {
        endOfFlags = true
        continue
      }
      if (!endOfFlags && tok.value.startsWith('-') && tok.value !== '-') {
        if (tok.value === '--no-preserve-root') {
          return {
            blocked: true,
            reason:
              'System safety policy blocked rm --no-preserve-root. This is an automatic runtime block (not a user rejection); do not attempt workarounds.'
          }
        }
        continue
      }
      const violation = isCatastrophicRmTarget(tok, currentCwd, workspaceCwd, homePath)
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
  const n = toolName.toLowerCase()
  if (n !== 'bash' && !n.endsWith('_bash') && n !== 'shell') {
    return null
  }
  const rec = input as { command?: unknown; cmd?: unknown }
  const cmd = rec.command ?? rec.cmd
  return typeof cmd === 'string' ? cmd : null
}

export function createDangerousRmPreToolUseHook(
  workspaceCwd: string = process.cwd()
): HookCallback {
  return async (input) => {
    const command =
      input.hook_event_name === 'PreToolUse'
        ? extractBashCommandFromToolInput(input.tool_name, input.tool_input)
        : null
    const verdict = command ? evaluateDangerousRmCommand(command, workspaceCwd) : null
    if (!verdict?.blocked) {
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
