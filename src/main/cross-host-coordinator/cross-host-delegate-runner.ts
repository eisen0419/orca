import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { composeAntigravityLaunchModel } from '../../shared/agent-session/options/catalog-providers/agent-session-option-catalog-antigravity'
import type {
  CrossHostDelegateAgentId,
  CrossHostDelegateTaskInput,
  CrossHostDelegateTaskResult
} from '../../shared/rpc-contract/cross-host/cross-host-delegate-params'
import {
  buildAugmentedUserCliPath,
  isForbiddenClaudeProxyModel,
  parseCodexConfigDefaults,
  resolveClientAgentBinary,
  resolveLocalMachineDisplayName
} from './cross-host-delegate-catalog'

const DEFAULT_DELEGATE_TIMEOUT_MS = 180_000
const MAX_CAPTURED_OUTPUT_CHARS = 256_000

// Matches standard CSI ANSI color/formatting sequences so headless CLI output arrives clean.
// oxlint-disable-next-line no-control-regex -- intentional ANSI CSI escape stripping
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[a-zA-Z]/g

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '')
}

async function resolveValidWorkingDirectory(
  requestedCwd: string | undefined,
  fallbackWorktreePath: string | null
): Promise<string> {
  const candidates = [requestedCwd, fallbackWorktreePath, homedir()].filter(
    (entry): entry is string => Boolean(entry && entry.trim().length > 0)
  )
  for (const candidate of candidates) {
    const resolved = resolve(candidate)
    const info = await stat(resolved).catch(() => null)
    if (info?.isDirectory()) {
      return resolved
    }
  }
  return homedir()
}

export function buildDelegatedCliArgs(input: {
  agent: CrossHostDelegateAgentId
  prompt: string
  cwd: string
  model: string | null
  effort: string | null
  writable: boolean
  codexLastMessagePath?: string
}): string[] {
  const { agent, prompt, cwd, model, effort, writable, codexLastMessagePath } = input
  switch (agent) {
    case 'codex': {
      const args = [
        'exec',
        '--ignore-user-config',
        '--skip-git-repo-check',
        '--ephemeral',
        '--dangerously-bypass-hook-trust',
        '--color',
        'never',
        '-s',
        writable ? 'workspace-write' : 'read-only',
        '-c',
        'approval_policy="never"',
        '-C',
        cwd
      ]
      if (model) {
        args.push('-m', model)
      }
      if (effort) {
        args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`)
      }
      if (codexLastMessagePath) {
        args.push('-o', codexLastMessagePath)
      }
      args.push(prompt)
      return args
    }
    case 'antigravity': {
      const args = ['--print', prompt, '--disable-slash-commands', '--dangerously-skip-permissions']
      if (!writable) {
        args.push('--sandbox')
      }
      if (model) {
        const effectiveModel = composeAntigravityLaunchModel(model, effort ?? undefined)
        args.push('--model', effectiveModel)
      }
      if (effort) {
        args.push('--effort', effort)
      }
      return args
    }
    case 'gemini': {
      const args = ['--skip-trust', '--approval-mode', writable ? 'yolo' : 'plan']
      if (model) {
        args.push('-m', model)
      }
      args.push('-p', prompt)
      return args
    }
    case 'grok': {
      const args = [
        '--cwd',
        cwd,
        '--no-subagents',
        '--permission-mode',
        writable ? 'acceptEdits' : 'auto'
      ]
      if (model) {
        args.push('-m', model)
      }
      if (effort) {
        args.push('--reasoning-effort', effort)
      }
      args.push('-p', prompt)
      return args
    }
    case 'opencode': {
      const args = ['run', '--dir', cwd, '--pure', '--auto']
      if (model && model !== 'default') {
        args.push('-m', model)
      }
      if (effort && effort !== 'auto') {
        args.push('--variant', effort)
      }
      args.push(prompt)
      return args
    }
    case 'pi': {
      const args: string[] = []
      if (model) {
        args.push('--model', model)
      }
      if (effort && effort !== 'auto') {
        args.push('--thinking', effort)
      }
      args.push('-p', prompt)
      return args
    }
  }
}

async function runHeadlessChildProcess(input: {
  binary: string
  args: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(input.binary, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false

    const appendBounded = (current: string, chunk: Buffer | string): string => {
      const next = current + chunk.toString()
      return next.length <= MAX_CAPTURED_OUTPUT_CHARS
        ? next
        : next.slice(next.length - MAX_CAPTURED_OUTPUT_CHARS)
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk)
    })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => {
        if (!child.killed) {
          child.kill('SIGKILL')
        }
      }, 2_000).unref()
    }, input.timeoutMs)

    child.once('error', (error) => {
      clearTimeout(timer)
      rejectPromise(error)
    })

    child.once('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ exitCode: code, stdout, stderr, timedOut })
    })
  })
}

export async function runLocalDelegatedAgentTask(
  task: CrossHostDelegateTaskInput,
  options?: {
    defaultWorktreePath?: string | null
    machineName?: string | null
    home?: string
    env?: NodeJS.ProcessEnv
  }
): Promise<CrossHostDelegateTaskResult> {
  const startedAt = Date.now()
  if (task.model && isForbiddenClaudeProxyModel(task.model)) {
    throw new Error(
      `Refusing model "${task.model}" on client machine: Claude models run exclusively on the paired remote Claude host.`
    )
  }

  const home = options?.home ?? homedir()
  const baseEnv = options?.env ?? process.env
  const binary = await resolveClientAgentBinary(task.agent, baseEnv, home)
  if (!binary) {
    throw new Error(`Agent CLI "${task.agent}" is not installed on this client machine.`)
  }

  const cwd = await resolveValidWorkingDirectory(task.cwd, options?.defaultWorktreePath ?? null)
  let effectiveModel = task.model?.trim() || null
  let effectiveEffort = task.effort?.trim() || null

  if (task.agent === 'codex' && (!effectiveModel || !effectiveEffort)) {
    const codexHome = baseEnv.CODEX_HOME?.trim() || join(home, '.codex')
    const configText = await readFile(join(codexHome, 'config.toml'), 'utf8').catch(() => '')
    const defaults = parseCodexConfigDefaults(configText)
    if (!effectiveModel && defaults.model && !isForbiddenClaudeProxyModel(defaults.model)) {
      effectiveModel = defaults.model
    }
    if (!effectiveEffort) {
      // Keep headless one-shot asks snappy when config sets ultra, while honoring explicit effort.
      effectiveEffort = defaults.effort && defaults.effort !== 'ultra' ? defaults.effort : 'high'
    }
  }

  const tempDir =
    task.agent === 'codex'
      ? await mkdtemp(join(tmpdir(), `orca-delegate-${randomUUID().slice(0, 8)}-`))
      : null
  const codexLastMessagePath = tempDir ? join(tempDir, 'last-message.txt') : undefined

  try {
    const args = buildDelegatedCliArgs({
      agent: task.agent,
      prompt: task.prompt,
      cwd,
      model: effectiveModel,
      effort: effectiveEffort,
      writable: task.writable === true,
      ...(codexLastMessagePath ? { codexLastMessagePath } : {})
    })

    const augmentedPath = buildAugmentedUserCliPath(baseEnv, home)
    const childEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      HOME: home,
      PATH: augmentedPath,
      NO_COLOR: '1',
      TERM: 'dumb',
      CI: '1'
    }

    const timeoutMs = task.timeoutMs ?? DEFAULT_DELEGATE_TIMEOUT_MS
    const outcome = await runHeadlessChildProcess({
      binary,
      args,
      cwd,
      env: childEnv,
      timeoutMs
    })

    if (outcome.timedOut) {
      throw new Error(
        `Delegated ${task.agent} run timed out after ${Math.round(timeoutMs / 1000)}s.`
      )
    }

    let answer = ''
    if (codexLastMessagePath) {
      answer = (await readFile(codexLastMessagePath, 'utf8').catch(() => '')).trim()
    }
    if (!answer) {
      answer = stripAnsi(outcome.stdout).trim()
    }

    if (outcome.exitCode !== 0 && !answer) {
      const detail = stripAnsi(outcome.stderr).trim() || `exit code ${String(outcome.exitCode)}`
      throw new Error(`Delegated ${task.agent} failed: ${detail.slice(0, 800)}`)
    }

    return {
      agent: task.agent,
      executedModel: effectiveModel,
      effort: effectiveEffort,
      machineName: resolveLocalMachineDisplayName(options?.machineName),
      cwd,
      answer,
      durationMs: Date.now() - startedAt
    }
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
