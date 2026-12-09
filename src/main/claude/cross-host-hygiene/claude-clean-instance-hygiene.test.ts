import { describe, expect, it } from 'vitest'
import {
  claudeContinuationGroupKey,
  createDangerousRmPreToolUseHook,
  evaluateDangerousRmCommand,
  isSameClaudeContinuationGroup,
  resolveIsolatedClaudeSettingSources,
  sanitizeClaudeInheritedHostEnv
} from './claude-clean-instance-hygiene'

describe('claude-clean-instance-hygiene', () => {
  it('strips nested Claude and Electron pollution variables plus ambient ANTHROPIC_* on isolated profiles', () => {
    const dirtyEnv: Record<string, string> = {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/runner',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SESSION_ID: 'sess-123',
      CLAUDE_CODE_PARENT_SESSION_ID: 'parent-456',
      ELECTRON_RUN_AS_NODE: '1',
      ANTHROPIC_API_KEY: 'sk-ambient-leak',
      ANTHROPIC_BASE_URL: 'https://rogue-proxy.invalid',
      ANTHROPIC_AUTH_TOKEN: 'ambient-auth'
    }

    const sanitized = sanitizeClaudeInheritedHostEnv(dirtyEnv, { isolatedProfile: true })
    expect(sanitized.PATH).toBe('/usr/bin:/bin')
    expect(sanitized.CLAUDECODE).toBeUndefined()
    expect(sanitized.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
    expect(sanitized.CLAUDE_CODE_SESSION_ID).toBeUndefined()
    expect(sanitized.CLAUDE_CODE_PARENT_SESSION_ID).toBeUndefined()
    expect(sanitized.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined()
    expect(sanitized.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(sanitized.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
  })

  it('excludes global ~/.claude user settingSources on isolated profiles while keeping them on default ~/.claude', () => {
    expect(
      resolveIsolatedClaudeSettingSources(
        ['user', 'project', 'local'],
        '/Users/runner/.claude',
        '/Users/runner'
      )
    ).toEqual(['user', 'project', 'local'])
    expect(
      resolveIsolatedClaudeSettingSources(
        ['user', 'project', 'local'],
        '/Users/runner/.orca/profiles/clean-a',
        '/Users/runner'
      )
    ).toEqual(['project', 'local'])
  })

  it('fences --resume continuation across differing isolated Claude account homes', () => {
    const keyA = claudeContinuationGroupKey('/Users/runner/.orca/profiles/account-a/')
    const keyB = claudeContinuationGroupKey('/Users/runner/.orca/profiles/account-b')
    expect(keyA).not.toBe(keyB)
    expect(
      isSameClaudeContinuationGroup(
        '/Users/runner/.orca/profiles/account-a',
        '/Users/runner/.orca/profiles/account-a/'
      )
    ).toBe(true)
    expect(
      isSameClaudeContinuationGroup(
        '/Users/runner/.orca/profiles/account-a',
        '/Users/runner/.orca/profiles/account-b'
      )
    ).toBe(false)
  })

  it('hard-intercepts catastrophic rm commands even under full-access / bypassPermissions while allowing project-local cleanups', async () => {
    const ws = '/Users/runner/workspaces/app'
    const home = '/Users/runner'
    expect(evaluateDangerousRmCommand('rm -rf /', ws, home).blocked).toBe(true)
    expect(
      evaluateDangerousRmCommand('sudo rm -rf --no-preserve-root /etc', ws, home).blocked
    ).toBe(true)
    expect(evaluateDangerousRmCommand('cd build && rm -rf ~/Documents', ws, home).blocked).toBe(
      true
    )
    expect(evaluateDangerousRmCommand('rm -rf $HOME/.ssh', ws, home).blocked).toBe(true)
    expect(evaluateDangerousRmCommand('rm -rf ../sibling-repo', ws, home).blocked).toBe(true)
    expect(evaluateDangerousRmCommand('rm -rf *', ws, home).blocked).toBe(true)

    expect(
      evaluateDangerousRmCommand('rm -rf dist build .turbo node_modules/.cache', ws, home).blocked
    ).toBe(false)
    expect(evaluateDangerousRmCommand('git rm -f obsolete.ts', ws, home).blocked).toBe(false)

    const hook = createDangerousRmPreToolUseHook(ws)
    const denied = await hook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf ~/' }
      } as never,
      'tool-1',
      { signal: new AbortController().signal }
    )
    expect(denied).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny'
      }
    })
  })
})
