import { z } from 'zod'

export const CROSS_HOST_DELEGATE_AGENT_IDS = [
  'codex',
  'antigravity',
  'gemini',
  'grok',
  'opencode',
  'pi'
] as const

export type CrossHostDelegateAgentId = (typeof CROSS_HOST_DELEGATE_AGENT_IDS)[number]

export const CrossHostDelegateAgentIdSchema = z.enum(CROSS_HOST_DELEGATE_AGENT_IDS)

export type CrossHostDelegateEffortChoice = {
  id: string
  label: string
  modelIdOverride?: string
}

export type CrossHostDelegateCatalogModel = {
  id: string
  label: string
  shortLabel?: string
  subProvider?: string
  description?: string
  isDefault?: boolean
  defaultEffort?: string
  efforts?: CrossHostDelegateEffortChoice[]
}

export type CrossHostDelegateCatalogAgent = {
  agent: CrossHostDelegateAgentId
  label: string
  models: CrossHostDelegateCatalogModel[]
}

export type CrossHostDelegateCatalogResult = {
  machineName: string
  runtimeId: string | null
  orcaWsPort: number | null
  agents: CrossHostDelegateCatalogAgent[]
}

export const CrossHostDelegateCatalogParams = z
  .object({
    forceRefresh: z.boolean().optional()
  })
  .optional()

export const CrossHostDelegatePrepareParams = z.object({
  worktree: z.string().min(1).optional()
})

export type CrossHostDelegatePrepareInput = z.infer<typeof CrossHostDelegatePrepareParams>

export type CrossHostDelegatePrepareResult = {
  machineName: string
  runtimeId: string | null
  localWorktreePath: string | null
  orcaWsPort: number | null
  orcaWsEndpoints: string[]
  delegateEndpoints: string[]
  delegateToken: string
  agents: CrossHostDelegateCatalogAgent[]
}

export const CrossHostDelegateTaskSchema = z.object({
  agent: CrossHostDelegateAgentIdSchema,
  model: z.string().trim().min(1).max(160).optional(),
  effort: z.string().trim().min(1).max(40).optional(),
  prompt: z.string().trim().min(1).max(200_000),
  cwd: z.string().trim().min(1).max(2048).optional(),
  writable: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional()
})

export type CrossHostDelegateTaskInput = z.infer<typeof CrossHostDelegateTaskSchema>

export type CrossHostDelegateTaskResult = {
  agent: CrossHostDelegateAgentId
  executedModel: string | null
  effort: string | null
  machineName: string
  cwd: string
  answer: string
  durationMs: number
}

export const CrossHostPairingSyncClientEndpointParams = z.object({
  clientRuntimeId: z.string().trim().min(1).optional(),
  clientMachineName: z.string().trim().min(1).optional(),
  wsEndpoints: z.array(z.string().trim().min(1)).min(1).max(16)
})

export type CrossHostPairingSyncClientEndpointInput = z.infer<
  typeof CrossHostPairingSyncClientEndpointParams
>

export type CrossHostPairingSyncClientEndpointResult = {
  updatedCount: number
}
