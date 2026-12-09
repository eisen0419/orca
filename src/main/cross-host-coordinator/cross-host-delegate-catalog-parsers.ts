import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { delimiter, join } from 'node:path'
import { parseAntigravityLevelModelId } from '../../shared/agent-session/options/catalog-providers/agent-session-option-catalog-antigravity'
import type {
  CrossHostDelegateAgentId,
  CrossHostDelegateCatalogModel,
  CrossHostDelegateEffortChoice
} from '../../shared/rpc-contract/cross-host/cross-host-delegate-params'

const AGENT_BINARY_NAMES: Readonly<Record<CrossHostDelegateAgentId, string>> = {
  codex: 'codex',
  antigravity: 'agy',
  gemini: 'gemini',
  grok: 'grok',
  opencode: 'opencode',
  pi: 'pi'
}

export const AGENT_DISPLAY_LABELS: Readonly<Record<CrossHostDelegateAgentId, string>> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  gemini: 'Gemini',
  grok: 'Grok',
  opencode: 'OpenCode',
  pi: 'Pi'
}

const EFFORT_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  auto: 'Auto',
  off: 'Off',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  'extra-high': 'Extra High',
  max: 'Max',
  ultra: 'Ultra'
}

export function formatEffortChoiceLabel(effortId: string): string {
  const normalized = effortId.trim().toLowerCase()
  return (
    EFFORT_DISPLAY_LABELS[normalized] ??
    (effortId.length > 0 ? effortId.charAt(0).toUpperCase() + effortId.slice(1) : effortId)
  )
}

export function buildStandardEffortChoices(
  levels: readonly string[]
): CrossHostDelegateEffortChoice[] {
  const seen = new Set<string>()
  const choices: CrossHostDelegateEffortChoice[] = []
  for (const raw of levels) {
    const id = raw.trim().toLowerCase()
    if (!id || seen.has(id)) {
      continue
    }
    seen.add(id)
    choices.push({ id, label: formatEffortChoiceLabel(id) })
  }
  return choices
}

export function formatShortModelLabel(label: string): string {
  const cleaned = label
    .replace(/\s*\((?:High|XHigh|Extra High|Medium|Low|Max|Ultra|Local)\)\s*$/i, '')
    .replace(/^GPT[-\s]+/i, '')
    .replace(/^Gemini\s+/i, '')
    .replace(/^Grok\s+/i, '')
    .replace(/-/g, ' ')
    .trim()
  if (cleaned.length <= 16) {
    return cleaned || label
  }
  return `${cleaned.slice(0, 15).trimEnd()}…`
}

/**
 * Enforces the clean-instance rule: local client delegation never invokes Claude models through
 * Antigravity, Grok, OpenCode, or any other non-Claude harness.
 */
export function isForbiddenClaudeProxyModel(idOrLabel: string): boolean {
  return /\b(?:claude|opus|sonnet|haiku)\b|(?:^|[-_/])(?:claude|opus|sonnet|haiku)(?:$|[-_/])/i.test(
    idOrLabel
  )
}

export function buildAugmentedUserCliPath(
  baseEnv: NodeJS.ProcessEnv = process.env,
  home = homedir()
): string {
  const candidates = [
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.grok', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(baseEnv.PATH ? baseEnv.PATH.split(delimiter) : []),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ]
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const dir of candidates) {
    const trimmed = dir.trim()
    if (!trimmed || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    ordered.push(trimmed)
  }
  return ordered.join(delimiter)
}

export async function resolveClientAgentBinary(
  agent: CrossHostDelegateAgentId,
  baseEnv: NodeJS.ProcessEnv = process.env,
  home = homedir()
): Promise<string | null> {
  const binaryName = AGENT_BINARY_NAMES[agent]
  const searchPath = buildAugmentedUserCliPath(baseEnv, home)
  for (const dir of searchPath.split(delimiter)) {
    if (!dir) {
      continue
    }
    const candidate = join(dir, binaryName)
    try {
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // Keep scanning candidate directories.
    }
  }
  return null
}

export function formatModelLabelFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .map((part) => {
      if (/^gpt$/i.test(part)) {
        return 'GPT'
      }
      if (/^[0-9.]+$/.test(part)) {
        return part
      }
      return part.charAt(0).toUpperCase() + part.slice(1)
    })
    .join(' ')
    .replace(/^GPT\s+([0-9])/i, 'GPT-$1')
}

export function parseCodexConfigDefaults(tomlText: string): {
  model: string | null
  effort: string | null
} {
  let model: string | null = null
  let effort: string | null = null
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('[')) {
      if (line.startsWith('[')) {
        break
      }
      continue
    }
    const modelMatch = /^model\s*=\s*["']([^"']+)["']/.exec(line)
    if (modelMatch?.[1]) {
      model = modelMatch[1].trim()
      continue
    }
    const effortMatch = /^model_reasoning_effort\s*=\s*["']([^"']+)["']/.exec(line)
    if (effortMatch?.[1]) {
      effort = effortMatch[1].trim()
    }
  }
  return { model, effort }
}

const ANTIGRAVITY_STANDARD_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const

export function parseAntigravityModelsOutput(stdout: string): CrossHostDelegateCatalogModel[] {
  const byFamily = new Map<
    string,
    { id: string; label: string; levels: Set<string>; sawCarbonHigh: boolean }
  >()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Fetching ')) {
      continue
    }
    const tabParts = line.split('\t')
    const rawId = (tabParts[0] ?? '').trim()
    const rawLabel = (tabParts[1] ?? rawId).trim()
    if (!rawId || /\s/.test(rawId)) {
      continue
    }
    if (isForbiddenClaudeProxyModel(rawId) || isForbiddenClaudeProxyModel(rawLabel)) {
      continue
    }
    const parsedLevel = parseAntigravityLevelModelId(rawId)
    const familyId = parsedLevel && parsedLevel.separator === '-' ? parsedLevel.family : rawId
    const cleanLabel = rawLabel
      .replace(/\s*\((?:None|Minimal|Low|Medium|High|XHigh|Extra High|Max)\)\s*$/i, '')
      .trim()
    const existing = byFamily.get(familyId)
    if (existing) {
      if (parsedLevel) {
        existing.levels.add(parsedLevel.level)
      }
      if (rawId === 'gemini-4-carbon-high') {
        existing.sawCarbonHigh = true
      }
    } else {
      const levels = new Set<string>(ANTIGRAVITY_STANDARD_LEVELS)
      if (parsedLevel) {
        levels.add(parsedLevel.level)
      }
      byFamily.set(familyId, {
        id: familyId,
        label: cleanLabel || formatModelLabelFromSlug(familyId),
        levels,
        sawCarbonHigh: rawId === 'gemini-4-carbon-high' || familyId === 'gemini-4-carbon'
      })
    }
  }

  const models: CrossHostDelegateCatalogModel[] = [...byFamily.values()].map((entry) => {
    const orderedLevels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter(
      (lvl) => entry.levels.has(lvl)
    )
    const defaultEffort = entry.levels.has('high') ? 'high' : (orderedLevels[0] ?? 'high')
    return {
      id: entry.id,
      label: entry.label,
      shortLabel: formatShortModelLabel(entry.label),
      defaultEffort,
      efforts: buildStandardEffortChoices(orderedLevels)
    }
  })

  if (models.length > 0) {
    const preferredIdx = models.findIndex((item) => item.id === 'gemini-4-carbon')
    const defaultIdx = Math.max(preferredIdx, 0)
    models[defaultIdx] = { ...models[defaultIdx]!, isDefault: true }
  }
  return models.slice(0, 12)
}

export function resolveLocalMachineDisplayName(configuredName?: string | null): string {
  const trimmed = configuredName?.trim()
  if (trimmed) {
    return trimmed
  }
  const host = hostname()
    .replace(/\.local$/i, '')
    .replace(/\.netbird\.selfhosted$/i, '')
    .trim()
  return host || 'Client Mac'
}
