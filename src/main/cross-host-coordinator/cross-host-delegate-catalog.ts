import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CODEX_SESSION_OPTION_CATALOG } from '../../shared/agent-session/options/catalog-providers/agent-session-option-catalog-claude-codex'
import { GEMINI_SESSION_OPTION_CATALOG } from '../../shared/agent-session/options/catalog-providers/agent-session-option-catalog-gemini-cursor'
import { GROK_SESSION_OPTION_CATALOG } from '../../shared/agent-session/options/catalog-providers/agent-session-option-catalog-grok'
import type {
  CrossHostDelegateAgentId,
  CrossHostDelegateCatalogAgent,
  CrossHostDelegateCatalogModel
} from '../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import {
  AGENT_DISPLAY_LABELS,
  buildAugmentedUserCliPath,
  buildStandardEffortChoices,
  formatModelLabelFromSlug,
  formatShortModelLabel,
  isForbiddenClaudeProxyModel,
  parseAntigravityModelsOutput,
  parseCodexConfigDefaults,
  resolveClientAgentBinary,
  resolveLocalMachineDisplayName
} from './cross-host-delegate-catalog-parsers'
import { parsePiModelsConfig } from './cross-host-delegate-pi-parser'

export {
  buildAugmentedUserCliPath,
  buildStandardEffortChoices,
  formatShortModelLabel,
  isForbiddenClaudeProxyModel,
  parseAntigravityModelsOutput,
  parseCodexConfigDefaults,
  parsePiModelsConfig,
  resolveClientAgentBinary,
  resolveLocalMachineDisplayName
}

const execFileAsync = promisify(execFile)

const CATALOG_CACHE_TTL_MS = 120_000
const CLI_PROBE_TIMEOUT_MS = 2_500

const CODEX_DEFAULT_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
const ANTIGRAVITY_DEFAULT_EFFORTS = buildStandardEffortChoices(['low', 'medium', 'high', 'xhigh'])

const ANTIGRAVITY_FALLBACK_MODELS: readonly CrossHostDelegateCatalogModel[] = [
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    shortLabel: '4 Carbon',
    isDefault: true,
    defaultEffort: 'high',
    efforts: ANTIGRAVITY_DEFAULT_EFFORTS
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    shortLabel: '4 Neon',
    defaultEffort: 'high',
    efforts: ANTIGRAVITY_DEFAULT_EFFORTS
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    shortLabel: '4 Hydrogen',
    defaultEffort: 'high',
    efforts: ANTIGRAVITY_DEFAULT_EFFORTS
  }
]

let cachedAgents: { at: number; agents: CrossHostDelegateCatalogAgent[] } | null = null

export function resetCrossHostDelegateCatalogCacheForTests(): void {
  cachedAgents = null
}

type CodexModelsCacheFile = {
  models?: readonly {
    slug?: string
    id?: string
    display_name?: string
    name?: string
    description?: string
    visibility?: string
    default_reasoning_level?: string
    supported_reasoning_levels?: readonly {
      effort?: string
    }[]
  }[]
}

async function discoverCodexModels(home = homedir()): Promise<CrossHostDelegateCatalogModel[]> {
  const codexHome = process.env.CODEX_HOME?.trim() || join(home, '.codex')
  const configText = await readFile(join(codexHome, 'config.toml'), 'utf8').catch(() => '')
  const configured = parseCodexConfigDefaults(configText)

  const byId = new Map<string, CrossHostDelegateCatalogModel>()
  if (configured.model && !isForbiddenClaudeProxyModel(configured.model)) {
    const label = formatModelLabelFromSlug(configured.model)
    byId.set(configured.model, {
      id: configured.model,
      label,
      shortLabel: formatShortModelLabel(label),
      isDefault: true,
      defaultEffort: configured.effort ?? 'high',
      efforts: buildStandardEffortChoices([
        ...CODEX_DEFAULT_EFFORT_LEVELS,
        ...(configured.effort ? [configured.effort] : [])
      ])
    })
  }

  const cacheText = await readFile(join(codexHome, 'models_cache.json'), 'utf8').catch(() => '')
  if (cacheText) {
    try {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: models_cache.json fields are optional and guarded below.
      const parsed = JSON.parse(cacheText) as CodexModelsCacheFile
      for (const entry of parsed.models ?? []) {
        if (entry.visibility && entry.visibility !== 'list') {
          continue
        }
        const id = (entry.slug ?? entry.id ?? '').trim()
        if (!id || isForbiddenClaudeProxyModel(id)) {
          continue
        }
        const label =
          (entry.display_name ?? entry.name ?? '').trim() || formatModelLabelFromSlug(id)
        if (isForbiddenClaudeProxyModel(label)) {
          continue
        }
        const rawLevels = (entry.supported_reasoning_levels ?? [])
          .map((lvl) => lvl.effort?.trim().toLowerCase() ?? '')
          .filter(Boolean)
        const efforts = buildStandardEffortChoices(
          rawLevels.length > 0 ? rawLevels : CODEX_DEFAULT_EFFORT_LEVELS
        )
        const existing = byId.get(id)
        const cacheDefaultEffort = entry.default_reasoning_level?.trim().toLowerCase()
        const resolvedDefaultEffort =
          existing?.defaultEffort ?? cacheDefaultEffort ?? efforts[0]?.id ?? 'low'
        byId.set(id, {
          id,
          label,
          shortLabel: formatShortModelLabel(label),
          ...(entry.description ? { description: entry.description } : {}),
          ...(existing?.isDefault ? { isDefault: true } : {}),
          defaultEffort: resolvedDefaultEffort,
          efforts
        })
      }
    } catch {
      // Fall back to static Codex seed below.
    }
  }

  if (byId.size === 0) {
    for (const seed of CODEX_SESSION_OPTION_CATALOG.models) {
      if (!isForbiddenClaudeProxyModel(seed.id)) {
        byId.set(seed.id, {
          id: seed.id,
          label: seed.label,
          shortLabel: formatShortModelLabel(seed.label),
          ...(seed.description ? { description: seed.description } : {}),
          defaultEffort: 'high',
          efforts: buildStandardEffortChoices(CODEX_DEFAULT_EFFORT_LEVELS)
        })
      }
    }
  }

  const list = [...byId.values()]
  if (list.length > 0 && !list.some((item) => item.isDefault)) {
    list[0] = { ...list[0]!, isDefault: true }
  }
  return list.slice(0, 24)
}

async function discoverAntigravityModels(
  agyBinary: string,
  augmentedPath: string
): Promise<CrossHostDelegateCatalogModel[]> {
  try {
    const { stdout } = await execFileAsync(agyBinary, ['models'], {
      timeout: CLI_PROBE_TIMEOUT_MS,
      env: { ...process.env, PATH: augmentedPath }
    })
    const parsed = parseAntigravityModelsOutput(stdout)
    if (parsed.length > 0) {
      return parsed
    }
  } catch {
    // Fall back to verified Gemini 4 models when offline or timed out.
  }
  return [...ANTIGRAVITY_FALLBACK_MODELS]
}

async function discoverPiModels(home = homedir()): Promise<CrossHostDelegateCatalogModel[]> {
  const piAgentDir = join(home, '.pi', 'agent')
  const [modelsText, settingsText] = await Promise.all([
    readFile(join(piAgentDir, 'models.json'), 'utf8').catch(() => ''),
    readFile(join(piAgentDir, 'settings.json'), 'utf8').catch(() => '')
  ])
  return parsePiModelsConfig(modelsText, settingsText)
}

function staticCatalogModelsFor(agent: CrossHostDelegateAgentId): CrossHostDelegateCatalogModel[] {
  if (agent === 'gemini') {
    const autoEfforts = buildStandardEffortChoices(['auto'])
    return GEMINI_SESSION_OPTION_CATALOG.models
      .filter((item) => !isForbiddenClaudeProxyModel(item.id))
      .map((item, idx) => ({
        id: item.id,
        label: item.label,
        shortLabel: formatShortModelLabel(item.label),
        defaultEffort: 'auto',
        efforts: autoEfforts,
        ...(idx === 0 || item.isDefault ? { isDefault: true } : {})
      }))
  }
  if (agent === 'grok') {
    return GROK_SESSION_OPTION_CATALOG.models
      .filter(
        (item) => !isForbiddenClaudeProxyModel(item.id) && !isForbiddenClaudeProxyModel(item.label)
      )
      .map((item) => {
        const levels =
          item.id === 'grok-4.5' ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh']
        return {
          id: item.id,
          label: item.label,
          shortLabel: formatShortModelLabel(item.label),
          ...(item.description ? { description: item.description } : {}),
          ...(item.isDefault ? { isDefault: true } : {}),
          defaultEffort: 'high',
          efforts: buildStandardEffortChoices(levels)
        }
      })
  }
  if (agent === 'opencode') {
    return [
      {
        id: 'default',
        label: 'OpenCode Default',
        shortLabel: 'Default',
        isDefault: true,
        defaultEffort: 'high',
        efforts: buildStandardEffortChoices(['low', 'medium', 'high'])
      }
    ]
  }
  return []
}

export async function discoverCrossHostClientAgents(options?: {
  forceRefresh?: boolean
  home?: string
  env?: NodeJS.ProcessEnv
}): Promise<CrossHostDelegateCatalogAgent[]> {
  const useDefaultContext = !options?.home && !options?.env
  if (
    useDefaultContext &&
    !options?.forceRefresh &&
    cachedAgents &&
    Date.now() - cachedAgents.at < CATALOG_CACHE_TTL_MS
  ) {
    return cachedAgents.agents
  }

  const home = options?.home ?? homedir()
  const baseEnv = options?.env ?? process.env
  const augmentedPath = buildAugmentedUserCliPath(baseEnv, home)
  const agentOrder: readonly CrossHostDelegateAgentId[] = [
    'codex',
    'antigravity',
    'gemini',
    'grok',
    'opencode',
    'pi'
  ]

  const discovered = await Promise.all(
    agentOrder.map(async (agent): Promise<CrossHostDelegateCatalogAgent | null> => {
      const binary = await resolveClientAgentBinary(agent, baseEnv, home)
      if (!binary) {
        return null
      }
      const models =
        agent === 'codex'
          ? await discoverCodexModels(home)
          : agent === 'antigravity'
            ? await discoverAntigravityModels(binary, augmentedPath)
            : agent === 'pi'
              ? await discoverPiModels(home)
              : staticCatalogModelsFor(agent)
      return { agent, label: AGENT_DISPLAY_LABELS[agent], models }
    })
  )

  const agents = discovered.filter(
    (entry): entry is CrossHostDelegateCatalogAgent => entry !== null
  )
  if (useDefaultContext) {
    cachedAgents = { at: Date.now(), agents }
  }
  return agents
}
