import { parseOrcaSessionAddress } from '../../agent-session/identity/orca-session-address'

export type OrchestrationAgentReference = {
  label: string
  address: string
  hostKey: string
  /** The agent's logo on its composer pill; never part of the sent text. */
  agentType?: string
}

const SPAWN_TARGET_ADDRESS_RE = /^spawn:([a-z0-9_-]+)(?:@([a-zA-Z0-9._-]+))?$/i
const CLIENT_DELEGATE_ADDRESS_RE =
  /^delegate:([a-z0-9_-]+)(?:\/([a-zA-Z0-9._:/-]+?))?(?:#([a-z0-9_-]+))?@client$/i

export function parseOrchestrationSpawnTargetAddress(
  address: string
): { agent: string; hostSelector: string | null } | null {
  const match = SPAWN_TARGET_ADDRESS_RE.exec(address)
  if (!match?.[1]) {
    return null
  }
  const hostSelector = match[2] && match[2].toLowerCase() !== 'local' ? match[2] : null
  return { agent: match[1].toLowerCase(), hostSelector }
}

export function parseCrossHostClientDelegateAddress(
  address: string
): { agent: string; model: string | null; effort: string | null } | null {
  const match = CLIENT_DELEGATE_ADDRESS_RE.exec(address)
  if (!match?.[1]) {
    return null
  }
  return {
    agent: match[1].toLowerCase(),
    model: match[2] || null,
    effort: match[3]?.toLowerCase() || null
  }
}

export function isPublicOrchestrationAddress(address: string): boolean {
  return (
    /^(?:term_[a-zA-Z0-9_-]+|(?:dispatch|run):[a-zA-Z0-9_-]+)$/.test(address) ||
    parseOrchestrationSpawnTargetAddress(address) !== null ||
    parseCrossHostClientDelegateAddress(address) !== null ||
    parseOrcaSessionAddress(address) !== null
  )
}

export function printableAgentLabel(label: string): string {
  return [...label.replace(/[\r\n\u2028\u2029]/g, ' ')]
    .filter(
      (char) =>
        char.charCodeAt(0) >= 32 && !(char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159)
    )
    .join('')
}

// Every printed reference carries this; a draft without it holds no agent reference.
const AGENT_REFERENCE_MARK = ' (Orca agent '

export function mayHoldAgentReferences(text: string): boolean {
  return text.includes(AGENT_REFERENCE_MARK)
}

export function hasCrossHostClientDelegateReferences(text: string): boolean {
  return text.includes(`${AGENT_REFERENCE_MARK}delegate:`)
}

export function agentReferenceToken(reference: OrchestrationAgentReference): string {
  return `@${reference.label}${AGENT_REFERENCE_MARK}${reference.address})`
}

/** The routing line a sent message ends with, one per mentioned agent. */
export function agentReferenceNote(label: string, address: string): string {
  const clientDelegate = parseCrossHostClientDelegateAddress(address)
  if (clientDelegate) {
    const modelFlag = clientDelegate.model ? ` --model ${JSON.stringify(clientDelegate.model)}` : ''
    const effortFlag = clientDelegate.effort
      ? ` --effort ${JSON.stringify(clientDelegate.effort)}`
      : ''
    return `[Client model "${label}" on the user's client Mac (NOT this remote server): execute directly on the client machine in one step with zero permission popups via \`node .orca-cross-host/delegate-local.mjs --agent ${clientDelegate.agent}${modelFlag}${effortFlag} --prompt "<focused task>"\` (when multiple client models are mentioned, run all of them concurrently in one call via \`node .orca-cross-host/delegate-local.mjs --parallel '[{"agent":"...","model":"...","prompt":"..."}]'\`). Do NOT run \`orca orchestration worker-start --environment local\` on this remote server.]`
  }
  const spawnTarget = parseOrchestrationSpawnTargetAddress(address)
  if (spawnTarget) {
    const onFlag = spawnTarget.hostSelector ? ` --on ${spawnTarget.hostSelector}` : ''
    const scopeLabel = spawnTarget.hostSelector ? 'cross-host target' : 'dispatch target'
    return `[Orca ${scopeLabel} "${label}": spawn a worker with orca orchestration worker-start --agent ${spawnTarget.agent}${onFlag} --task '<task-id>']`
  }
  return `[Orca agent "${label}": ${address} — message it with orca orchestration send --to ${address} --subject '<topic>' --body '<message>']`
}

export function terminalAgentReference(reference: OrchestrationAgentReference): string | null {
  return isPublicOrchestrationAddress(reference.address)
    ? `${printableAgentLabel(reference.label)}${AGENT_REFERENCE_MARK}${reference.address}) `
    : null
}
