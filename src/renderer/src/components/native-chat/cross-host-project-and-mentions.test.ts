import { describe, expect, it } from 'vitest'
import {
  agentReferenceNote,
  agentReferenceToken,
  hasCrossHostClientDelegateReferences,
  isPublicOrchestrationAddress,
  parseCrossHostClientDelegateAddress,
  parseOrchestrationSpawnTargetAddress
} from '../../../../shared/orchestration/mailbox/orchestration-agent-reference'
import { getProjectIdentityKey } from '../../../../shared/project/host-setup/project-host-setup-projection'
import { overlayRuntimeEnvironmentSidecar } from '../../../../shared/remote-runtime/host-store/runtime-environment-sidecar'
import { isRuntimeHostKnownUnreachable } from '@/runtime/hosts/connections/runtime-host-connection-state'
import { serializeNativeChatAgentReferences } from './composer/pickers/native-chat-agent-reference-send'
import {
  buildCrossHostComposerAgentMentions,
  decodeCrossHostPickValue,
  encodeCrossHostPickValue
} from './cross-host-composer-mentions'
import {
  buildCrossHostDelegateModelReference,
  getCrossHostModelPickerPreferences,
  resetCrossHostModelPickerPreferencesForTests,
  setCrossHostModelEffort,
  toggleCrossHostModelFavorite
} from './cross-host-model-picker-preferences'

describe('cross-host Logical Shared Projects, @ mentions, worker_done coalescing, and alwaysOn flag', () => {
  it('merges local and paired-remote clones of the same Git repo into one Logical Shared Project identity', () => {
    const localRepo = {
      id: 'local-1',
      gitRemoteIdentity: {
        canonicalKey: 'github.com/eisen0419/orca',
        remoteName: 'origin',
        remoteUrl: 'git@github.com:eisen0419/orca.git'
      }
    }
    const remoteRepoOmittedUrl = {
      id: 'remote-1',
      gitRemoteIdentity: {
        canonicalKey: 'GitHub.com/Eisen0419/Orca.git',
        remoteName: '',
        remoteUrl: ''
      }
    }
    const selfHostedLocal = {
      id: 'local-git-2',
      gitRemoteIdentity: {
        canonicalKey: '',
        remoteName: 'origin',
        remoteUrl: 'git@git.internal.local:CoreTeam/Engine.git'
      }
    }
    const selfHostedRemote = {
      id: 'remote-git-2',
      gitRemoteIdentity: {
        canonicalKey: 'GIT.INTERNAL.LOCAL/coreteam/engine/',
        remoteName: '',
        remoteUrl: ''
      }
    }

    expect(getProjectIdentityKey(localRepo)).toBe('github:eisen0419/orca')
    expect(getProjectIdentityKey(remoteRepoOmittedUrl)).toBe('github:eisen0419/orca')
    expect(getProjectIdentityKey(selfHostedLocal)).toBe('git:git.internal.local/coreteam/engine')
    expect(getProjectIdentityKey(selfHostedRemote)).toBe('git:git.internal.local/coreteam/engine')
  })

  it('builds composer @ cross-host agent mentions sorted with alwaysOn hosts first and serializes worker-start instructions', () => {
    const entries = buildCrossHostComposerAgentMentions([
      { id: 'env-laptop', name: 'aux-laptop', alwaysOn: false },
      { id: 'env-mini', name: 'us-macmini', alwaysOn: true }
    ])
    expect(entries[0]?.mention.name).toBe('claude · us-macmini')
    expect(entries[0]?.reference.address).toBe('spawn:claude@us-macmini')
    expect(isPublicOrchestrationAddress('spawn:claude@us-macmini')).toBe(true)
    expect(parseOrchestrationSpawnTargetAddress('spawn:claude@us-macmini')).toEqual({
      agent: 'claude',
      hostSelector: 'us-macmini'
    })
    expect(agentReferenceNote('claude · us-macmini', 'spawn:claude@us-macmini')).toContain(
      'orca orchestration worker-start --agent claude --on us-macmini'
    )
    expect(agentReferenceNote('codex · local', 'spawn:codex@local')).toContain(
      'orca orchestration worker-start --agent codex --task'
    )
  })

  it('routes @ mentions inside a remote Claude session exclusively to concrete client models with one-step zero-popup instructions', () => {
    const entries = buildCrossHostComposerAgentMentions(
      [{ id: 'env-mini', name: 'us-macmini', alwaysOn: true }],
      {
        activeRuntimeEnvironmentId: 'env-mini',
        clientCatalog: {
          machineName: 'EisenMacProBot',
          agents: [
            {
              agent: 'codex',
              label: 'Codex',
              models: [
                {
                  id: 'gpt-6.2-astra',
                  label: 'GPT-6.2-Astra',
                  isDefault: true,
                  defaultEffort: 'high'
                },
                { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }
              ]
            },
            {
              agent: 'antigravity',
              label: 'Antigravity',
              models: [
                { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', isDefault: true }
              ]
            }
          ]
        }
      }
    )

    // Must never emit ambiguous `spawn:*@local` or `spawn:*@us-macmini` inside the remote Claude tab
    expect(entries.some((e) => e.reference.address.startsWith('spawn:'))).toBe(false)
    expect(entries.map((e) => e.mention.name)).toEqual([
      'Codex · GPT-6.2-Astra (High)',
      'Codex · GPT-6.2-Sol (Low)',
      'Antigravity · Gemini 4 Carbon (Low)'
    ])

    const codexRef = entries[0]!.reference
    expect(codexRef.address).toBe('delegate:codex/gpt-6.2-astra#high@client')
    expect(isPublicOrchestrationAddress(codexRef.address)).toBe(true)
    expect(parseCrossHostClientDelegateAddress(codexRef.address)).toEqual({
      agent: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'high'
    })

    const token = agentReferenceToken(codexRef)
    expect(hasCrossHostClientDelegateReferences(token)).toBe(true)
    const serialized = serializeNativeChatAgentReferences(token, {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'nativeChatAgentReference', attrs: codexRef }]
        }
      ]
    })
    expect(serialized).toContain('node .orca-cross-host/delegate-local.mjs --agent codex')
    expect(serialized).toContain('--model "gpt-6.2-astra"')
    expect(serialized).toContain('--effort "high"')
    expect(serialized).toContain('Do NOT run `orca orchestration worker-start --environment local`')
  })

  it('persists model picker favorites and per-model reasoning efforts and encodes dynamic @ picks', () => {
    resetCrossHostModelPickerPreferencesForTests()
    const added = toggleCrossHostModelFavorite('codex', 'gpt-6.2-astra')
    expect(added).toBe(true)
    expect(getCrossHostModelPickerPreferences().favorites).toContain('codex:gpt-6.2-astra')

    setCrossHostModelEffort('codex', 'gpt-6.2-astra', 'ultra')
    const built = buildCrossHostDelegateModelReference({
      agentGroup: { agent: 'codex', label: 'Codex' },
      model: {
        id: 'gpt-6.2-astra',
        label: 'GPT-6.2-Astra',
        defaultEffort: 'low',
        efforts: [
          { id: 'low', label: 'Low' },
          { id: 'high', label: 'High' },
          { id: 'ultra', label: 'Ultra' }
        ]
      }
    })
    expect(built.effortChoice.id).toBe('ultra')
    expect(built.reference.label).toBe('Codex · GPT-6.2-Astra (Ultra)')
    expect(built.reference.address).toBe('delegate:codex/gpt-6.2-astra#ultra@client')

    const encoded = encodeCrossHostPickValue(built.reference)
    expect(decodeCrossHostPickValue(encoded)).toEqual(built.reference)

    // Pi provider/id with embedded slash parses cleanly through CLIENT_DELEGATE_ADDRESS_RE
    const piBuilt = buildCrossHostDelegateModelReference({
      agentGroup: { agent: 'pi', label: 'Pi' },
      model: {
        id: 'colab-ripple//content/ripple-nvfp4',
        label: 'Colab｜Ripple NVFP4',
        subProvider: 'colab-ripple',
        defaultEffort: 'high',
        efforts: [
          { id: 'low', label: 'Low' },
          { id: 'high', label: 'High' }
        ]
      }
    })
    expect(parseCrossHostClientDelegateAddress(piBuilt.reference.address)).toEqual({
      agent: 'pi',
      model: 'colab-ripple//content/ripple-nvfp4',
      effort: 'high'
    })

    const removed = toggleCrossHostModelFavorite('codex', 'gpt-6.2-astra')
    expect(removed).toBe(false)
    resetCrossHostModelPickerPreferencesForTests()
  })

  it('overlays alwaysOn from downgrade-safe sidecar and expires transient unreachable snapshots after 5 s', () => {
    const persisted = {
      id: 'env-1',
      name: 'us-macmini',
      createdAt: 1_000,
      updatedAt: 1_000,
      pairingRevision: 1_000,
      lastUsedAt: null,
      runtimeId: 'rt-1',
      endpoints: [
        {
          id: 'ep-1',
          kind: 'websocket' as const,
          label: 'WebSocket',
          endpoint: 'ws://100.85.165.196:6768',
          deviceToken: 'tok-1',
          publicKeyB64: 'cHViLWtleQ=='
        }
      ],
      preferredEndpointId: 'ep-1'
    }
    const overlaid = overlayRuntimeEnvironmentSidecar(persisted, {
      binding: {
        createdAt: 1_000,
        pairingRevision: 1_000,
        preferredEndpointId: 'ep-1'
      },
      alwaysOn: true
    })
    expect(overlaid.alwaysOn).toBe(true)

    const transientSnapshot = {
      checkedAt: 10_000,
      transport: 'disconnected' as const,
      verification: 'unverified' as const
    } as never
    expect(isRuntimeHostKnownUnreachable(transientSnapshot, { alwaysOn: false, now: 30_000 })).toBe(
      true
    )
    expect(isRuntimeHostKnownUnreachable(transientSnapshot, { alwaysOn: true, now: 12_000 })).toBe(
      true
    )
    expect(isRuntimeHostKnownUnreachable(transientSnapshot, { alwaysOn: true, now: 16_000 })).toBe(
      false
    )
  })
})
