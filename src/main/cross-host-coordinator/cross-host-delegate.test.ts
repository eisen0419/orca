import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { buildRemoteDelegateLocalScriptSource } from '../../renderer/src/lib/agent-session/launch/cross-host/cross-host-delegate-remote-script'
import {
  discoverCrossHostClientAgents,
  isForbiddenClaudeProxyModel,
  parseAntigravityModelsOutput,
  parseCodexConfigDefaults,
  parsePiModelsConfig,
  resetCrossHostDelegateCatalogCacheForTests
} from './cross-host-delegate-catalog'
import { buildDelegatedCliArgs, runLocalDelegatedAgentTask } from './cross-host-delegate-runner'
import {
  CrossHostDelegateServer,
  syncPairedClientEndpointInStore
} from './cross-host-delegate-server'
import { isExcludedCrossHostSyncPath, isUntrackedHeavyArtifactPath } from './cross-host-git-helpers'

const execFileAsync = promisify(execFile)

describe('cross-host T3-style one-step client delegation and reverse port self-healing', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    resetCrossHostDelegateCatalogCacheForTests()
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('blocks Claude proxy models on client harnesses while admitting native Codex, Gemini, and Grok models', () => {
    expect(isForbiddenClaudeProxyModel('claude-opus-5-5-high')).toBe(true)
    expect(isForbiddenClaudeProxyModel('claude-sonnet-5-5-medium')).toBe(true)
    expect(isForbiddenClaudeProxyModel('anthropic/claude-haiku')).toBe(true)
    expect(isForbiddenClaudeProxyModel('gpt-6.2-astra')).toBe(false)
    expect(isForbiddenClaudeProxyModel('gpt-6.2-sol')).toBe(false)
    expect(isForbiddenClaudeProxyModel('gemini-4-carbon-high')).toBe(false)
    expect(isForbiddenClaudeProxyModel('grok-4.7')).toBe(false)

    const agyRaw = [
      'Fetching available models...',
      'gemini-4-carbon-high\tGemini 4 Carbon (High)',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)'
    ].join('\n')
    const parsedAgy = parseAntigravityModelsOutput(agyRaw)
    expect(parsedAgy.map((m) => m.id)).toEqual(['gemini-4-carbon', 'gemini-4-neon'])
    expect(parsedAgy.map((m) => m.label)).toEqual(['Gemini 4 Carbon', 'Gemini 4 Neon'])
    expect(parsedAgy[0]?.isDefault).toBe(true)
    expect(parsedAgy[1]?.efforts?.map((e) => e.id)).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('discovers Pi models with provider/id slugs, thinking levels, and Claude proxy filtering', async () => {
    const piModels = parsePiModelsConfig(
      JSON.stringify({
        providers: {
          'lan-qwen': {
            name: 'LAN Qwen',
            models: [
              {
                id: 'qwen3.8-flash-next-iq3_s',
                name: 'Qwen3.8 Flash Next IQ3_S (Local)',
                reasoning: true
              }
            ]
          },
          'colab-ripple': {
            name: 'Colab Ripple',
            models: [
              {
                id: '/content/ripple-nvfp4',
                name: 'Colab｜Ripple NVFP4 (ripple-g4)',
                reasoning: true,
                thinkingLevelMap: {
                  low: 'low',
                  medium: null,
                  high: 'high',
                  max: 'max'
                }
              }
            ]
          },
          'anthropic-proxy': {
            name: 'Claude Proxy',
            models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', reasoning: true }]
          }
        }
      }),
      JSON.stringify({
        defaultProvider: 'lan-qwen',
        defaultModel: 'qwen3.8-flash-next-iq3_s',
        defaultThinkingLevel: 'high'
      })
    )

    expect(piModels.map((m) => m.id)).toEqual([
      'lan-qwen/qwen3.8-flash-next-iq3_s',
      'colab-ripple//content/ripple-nvfp4'
    ])
    expect(piModels[0]?.subProvider).toBe('lan-qwen')
    expect(piModels[0]?.isDefault).toBe(true)
    expect(piModels[0]?.efforts?.map((e) => e.id)).toEqual(['low', 'medium', 'high'])
    expect(piModels[1]?.efforts?.map((e) => e.id)).toEqual(['low', 'high', 'max'])

    // Verify Codex models_cache.json supported_reasoning_levels (Low..Ultra) discovery
    const dir = await mkdtemp(join(tmpdir(), 'orca-codex-levels-'))
    tempDirs.push(dir)
    const fakeHome = join(dir, 'home')
    const binDir = join(fakeHome, '.local', 'bin')
    const codexDir = join(fakeHome, '.codex')
    await mkdir(binDir, { recursive: true })
    await mkdir(codexDir, { recursive: true })
    const codexBin = join(binDir, 'codex')
    await writeFile(codexBin, '#!/bin/sh\nexit 0\n')
    await chmod(codexBin, 0o755)
    await writeFile(
      join(codexDir, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-6.2-astra',
            display_name: 'GPT-6.2-Astra',
            visibility: 'list',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [
              { effort: 'low' },
              { effort: 'medium' },
              { effort: 'high' },
              { effort: 'xhigh' },
              { effort: 'max' },
              { effort: 'ultra' }
            ]
          }
        ]
      })
    )
    const discovered = await discoverCrossHostClientAgents({
      home: fakeHome,
      env: { PATH: binDir }
    })
    const codexAgent = discovered.find((a) => a.agent === 'codex')
    expect(codexAgent?.models[0]?.id).toBe('gpt-6.2-astra')
    expect(codexAgent?.models[0]?.defaultEffort).toBe('low')
    expect(codexAgent?.models[0]?.efforts?.map((e) => e.label)).toEqual([
      'Low',
      'Medium',
      'High',
      'Extra High',
      'Max',
      'Ultra'
    ])
  })

  it('parses top-level ~/.codex/config.toml defaults without leaking nested table keys', () => {
    const toml = [
      '# root codex config',
      'model = "gpt-6.2-astra"',
      'model_reasoning_effort = "ultra"',
      '',
      '[profiles.review]',
      'model = "gpt-5.5"'
    ].join('\n')
    expect(parseCodexConfigDefaults(toml)).toEqual({
      model: 'gpt-6.2-astra',
      effort: 'ultra'
    })
  })

  it('builds zero-popup non-interactive CLI flags for Codex, Antigravity, Gemini, Grok, and OpenCode', () => {
    const codexArgs = buildDelegatedCliArgs({
      agent: 'codex',
      prompt: 'Check model identity',
      cwd: '/workspace/app',
      model: 'gpt-6.2-astra',
      effort: 'high',
      writable: false,
      codexLastMessagePath: '/tmp/out.txt'
    })
    expect(codexArgs).toContain('--ignore-user-config')
    expect(codexArgs).toContain('approval_policy="never"')
    expect(codexArgs).toContain('read-only')
    expect(codexArgs).toContain('gpt-6.2-astra')

    const agyArgs = buildDelegatedCliArgs({
      agent: 'antigravity',
      prompt: 'Check model identity',
      cwd: '/workspace/app',
      model: 'gemini-4-carbon-high',
      effort: null,
      writable: false
    })
    expect(agyArgs).toContain('--print')
    expect(agyArgs).toContain('--dangerously-skip-permissions')
    expect(agyArgs).toContain('--sandbox')
    expect(agyArgs).toContain('gemini-4-carbon-high')
  })

  it('excludes .orca-cross-host bridge files from git snapshots and reverse workspace sync', () => {
    expect(isExcludedCrossHostSyncPath('.orca-cross-host/delegate-config.json')).toBe(true)
    expect(isExcludedCrossHostSyncPath('.orca-cross-host/delegate-local.mjs')).toBe(true)
    expect(isUntrackedHeavyArtifactPath('.orca-cross-host/mailbox-request.json')).toBe(true)
  })

  it('self-heals stale client WebSocket ports in orca-environments.json while preserving E2EE tokens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-port-heal-'))
    tempDirs.push(dir)
    const storePath = join(dir, 'orca-environments.json')
    await writeFile(
      storePath,
      JSON.stringify(
        {
          version: 1,
          environments: [
            {
              id: 'env-mbp',
              name: 'eisen-mbp',
              runtimeId: 'old-rt',
              endpoints: [
                {
                  id: 'ws-1',
                  kind: 'websocket',
                  endpoint: 'ws://100.85.105.99:6768',
                  deviceToken: 'keep-secret-token',
                  publicKeyB64: 'keep-pubkey'
                }
              ]
            }
          ]
        },
        null,
        2
      )
    )

    const result = await syncPairedClientEndpointInStore(dir, {
      clientRuntimeId: 'new-rt-6770',
      clientMachineName: 'EisenMacProBot',
      wsEndpoints: ['ws://100.85.105.99:6770', 'ws://192.168.2.106:6770']
    })
    expect(result.updatedCount).toBe(1)

    const updated = JSON.parse(await readFile(storePath, 'utf8')) as {
      environments: {
        runtimeId: string
        endpoints: { endpoint: string; deviceToken: string; publicKeyB64: string }[]
      }[]
    }
    expect(updated.environments[0]?.runtimeId).toBe('new-rt-6770')
    expect(updated.environments[0]?.endpoints[0]?.endpoint).toBe('ws://100.85.105.99:6770')
    expect(updated.environments[0]?.endpoints[0]?.deviceToken).toBe('keep-secret-token')
    expect(updated.environments[0]?.endpoints[0]?.publicKeyB64).toBe('keep-pubkey')
  })

  it('executes single and parallel delegated model asks end-to-end through delegate-local.mjs and CrossHostDelegateServer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-delegate-e2e-'))
    tempDirs.push(dir)
    const fakeHome = join(dir, 'home')
    const binDir = join(fakeHome, '.local', 'bin')
    const worktreeDir = join(dir, 'worktree')
    const bridgeDir = join(dir, 'remote', '.orca-cross-host')
    await mkdir(binDir, { recursive: true })
    await mkdir(worktreeDir, { recursive: true })
    await mkdir(bridgeDir, { recursive: true })

    // Create mock codex and agy binaries in fakeHome/.local/bin
    const codexBin = join(binDir, 'codex')
    await writeFile(
      codexBin,
      [
        '#!/usr/bin/env node',
        "import { writeFileSync } from 'node:fs'",
        'const args = process.argv.slice(2)',
        "const outIdx = args.indexOf('-o')",
        "const modelIdx = args.indexOf('-m')",
        "const model = modelIdx >= 0 ? args[modelIdx + 1] : 'default-codex'",
        'const prompt = args[args.length - 1]',
        'const reply = `CODEX(${model})@${process.cwd()}: ${prompt}`',
        'if (outIdx >= 0 && args[outIdx + 1]) writeFileSync(args[outIdx + 1], reply)',
        'console.log(reply)'
      ].join('\n')
    )
    await chmod(codexBin, 0o755)

    const agyBin = join(binDir, 'agy')
    await writeFile(
      agyBin,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2)',
        "const printIdx = args.indexOf('--print')",
        "const modelIdx = args.indexOf('--model')",
        "const model = modelIdx >= 0 ? args[modelIdx + 1] : 'default-agy'",
        "const prompt = printIdx >= 0 ? args[printIdx + 1] : ''",
        'console.log(`AGY(${model}): ${prompt}`)'
      ].join('\n')
    )
    await chmod(agyBin, 0o755)

    // Verify direct runner invocation with isolated fakeHome
    const directRes = await runLocalDelegatedAgentTask(
      {
        agent: 'codex',
        model: 'gpt-6.2-astra',
        prompt: 'Who are you?'
      },
      {
        defaultWorktreePath: worktreeDir,
        machineName: 'ClientMacTest',
        home: fakeHome,
        env: { ...process.env, PATH: binDir }
      }
    )
    expect(directRes.executedModel).toBe('gpt-6.2-astra')
    expect(directRes.machineName).toBe('ClientMacTest')
    expect(directRes.answer).toContain('CODEX(gpt-6.2-astra)')

    // Verify full HTTP server + generated delegate-local.mjs parallel execution
    const origHome = process.env.HOME
    const origPath = process.env.PATH
    process.env.HOME = fakeHome
    process.env.PATH = `${binDir}:${origPath ?? ''}`
    const server = new CrossHostDelegateServer()
    try {
      server.setDefaultContext({ worktreePath: worktreeDir, machineName: 'ClientMacTest' })
      const port = await server.ensureStarted()

      const unauth = await fetch(`http://127.0.0.1:${port}/v1/health`)
      expect(unauth.status).toBe(401)

      const scriptPath = join(bridgeDir, 'delegate-local.mjs')
      await writeFile(scriptPath, buildRemoteDelegateLocalScriptSource(), { mode: 0o755 })
      await writeFile(
        join(bridgeDir, 'delegate-config.json'),
        JSON.stringify({
          version: 1,
          machineName: 'ClientMacTest',
          localWorktreePath: worktreeDir,
          delegateEndpoints: [`http://127.0.0.1:${port}`],
          delegateToken: server.getToken()
        })
      )

      const { stdout } = await execFileAsync(process.execPath, [
        scriptPath,
        '--parallel',
        JSON.stringify([
          { agent: 'codex', model: 'gpt-6.2-astra', prompt: 'Hello from Claude' },
          { agent: 'antigravity', model: 'gemini-4-carbon-high', prompt: 'Hello from Claude' }
        ])
      ])
      const parsed = JSON.parse(stdout) as {
        ok: boolean
        results: { ok: boolean; result?: { answer: string } }[]
      }
      expect(parsed.ok).toBe(true)
      expect(parsed.results).toHaveLength(2)
      expect(parsed.results[0]?.result?.answer).toContain('CODEX(gpt-6.2-astra)')
      expect(parsed.results[1]?.result?.answer).toContain('AGY(gemini-4-carbon-high)')
    } finally {
      await server.stop()
      process.env.HOME = origHome
      process.env.PATH = origPath
    }
  })
})
