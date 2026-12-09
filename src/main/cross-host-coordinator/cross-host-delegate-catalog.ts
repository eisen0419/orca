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
  formatModelLabelFromSlug,
  isForbiddenClaudeProxyModel,
  parseAntigravityModelsOutput,
  parseCodexConfigDefaults,
  resolveClientAgentBinary,
  resolveLocalMachineDisplayName
} from './cross-host-delegate-catalog-parsers'

export {
  buildAugmentedUserCliPath,
  isForbiddenClaudeProxyModel,
  parseAntigravityModelsOutput,
  parseCodexConfigDefaults,
  resolveClientAgentBinary,
  resolveLocalMachineDisplayName
}

const execFileAsync = promisify(execFile)

const CATALOG_CACHE_TTL_MS = 120_000
const CLI_PROBE_TIMEOUT_MS = 6_000

const ANTIGRAVITY_FALLBACK_MODELS: readonly CrossHostDelegateCatalogModel[] = [
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', isDefault: true },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }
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
  }[]
}

async function discoverCodexModels(home = homedir()): Promise<CrossHostDelegateCatalogModel[]> {
  const codexHome = process.env.CODEX_HOME?.trim() || join(home, '.codex')
  const configText = await readFile(join(codexHome, 'config.toml'), 'utf8').catch(() => '')
  const configured = parseCodexConfigDefaults(configText)

  const byId = new Map<string, CrossHostDelegateCatalogModel>()
  if (configured.model && !isForbiddenClaudeProxyModel(configured.model)) {
    byId.set(configured.model, {
      id: configured.model,
      label: formatModelLabelFromSlug(configured.model),
      isDefault: true,
      ...(configured.effort ? { defaultEffort: configured.effort } : {})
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
        const existing = byId.get(id)
        byId.set(id, {
          id,
          label,
          ...(entry.description ? { description: entry.description } : {}),
          ...(existing?.isDefault ? { isDefault: true } : {}),
          ...(existing?.defaultEffort ? { defaultEffort: existing.defaultEffort } : {})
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
          ...(seed.description ? { description: seed.description } : {})
        })
      }
    }
  }

  const list = [...byId.values()]
  if (list.length > 0 && !list.some((item) => item.isDefault)) {
    list[0] = { ...list[0]!, isDefault: true }
  }
  return list.slice(0, 8)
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

function staticCatalogModelsFor(agent: CrossHostDelegateAgentId): CrossHostDelegateCatalogModel[] {
  if (agent === 'gemini') {
    return GEMINI_SESSION_OPTION_CATALOG.models
      .filter((item) => !isForbiddenClaudeProxyModel(item.id))
      .map((item, idx) => ({
        id: item.id,
        label: item.label,
        ...(idx === 0 || item.isDefault ? { isDefault: true } : {})
      }))
  }
  if (agent === 'grok') {
    return GROK_SESSION_OPTION_CATALOG.models
      .filter(
        (item) => !isForbiddenClaudeProxyModel(item.id) && !isForbiddenClaudeProxyModel(item.label)
      )
      .map((item) => ({
        id: item.id,
        label: item.label,
        ...(item.description ? { description: item.description } : {}),
        ...(item.isDefault ? { isDefault: true } : {})
      }))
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
