import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  CrossHostMacBuildError,
  withNoAsar,
  type CrossHostMacUpdaterConfig
} from './cross-host-mac-updater-config'
import { updateAsarIntegrityAndSignMacBundle } from './cross-host-mac-codesign'

const execFileAsync = promisify(execFile)
const PATCH_CONFLICT_EXIT_CODE = 42

export async function probeReachableOmarchyHost(hosts: readonly string[]): Promise<string> {
  for (const host of hosts) {
    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/ssh',
        [
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=2',
          '-o',
          'StrictHostKeyChecking=accept-new',
          host,
          'echo OMARCHY_OK'
        ],
        { timeout: 4_500 }
      )
      if (stdout.includes('OMARCHY_OK')) {
        return host
      }
    } catch {
      // Probe next candidate (e.g. wired LAN -> SSH alias -> NetBird fallback).
    }
  }
  throw new CrossHostMacBuildError(
    'omarchy-unreachable',
    '编译主机 omarchy 当前不可达，后台稍后会自动重试。'
  )
}

function buildRemoteSynthesisScript({
  version,
  upstreamTag,
  upstreamRepoUrl,
  patchRepoUrl,
  patchBranch
}: {
  version: string
  upstreamTag: string
  upstreamRepoUrl: string
  patchRepoUrl: string
  patchBranch: string
}): string {
  return [
    'set -euo pipefail',
    'export PATH="$HOME/.local/share/pnpm:$HOME/.cargo/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
    'eval "$(omarchy-ws --env antigravity orca auto-updater)"',
    'REPO_DIR="$OMARCHY_WS/repo"',
    'SEED_DIR="/home/eisen/workspaces/antigravity/orca/remote-claude-picker/repo"',
    `OUT_RES="$OMARCHY_WS/out-resources-${version}"`,
    'echo "PROGRESS:42"',
    'if [ ! -d "$REPO_DIR/.git" ]; then',
    '  rm -rf "$REPO_DIR"',
    '  mkdir -p "$OMARCHY_WS"',
    `  git -c http.proxy=http://192.168.2.1:17893 -c https.proxy=http://192.168.2.1:17893 clone --filter=blob:none --no-checkout "${upstreamRepoUrl}" "$REPO_DIR"`,
    '  if [ -d "$SEED_DIR/node_modules" ]; then',
    '    cp -a --reflink=auto "$SEED_DIR/node_modules" "$REPO_DIR/node_modules" 2>/dev/null || true',
    '  fi',
    '  if [ -d "$SEED_DIR/mobile/node_modules" ]; then',
    '    mkdir -p "$REPO_DIR/mobile"',
    '    cp -a --reflink=auto "$SEED_DIR/mobile/node_modules" "$REPO_DIR/mobile/node_modules" 2>/dev/null || true',
    '  fi',
    'fi',
    'cd "$REPO_DIR"',
    `git remote set-url upstream "${upstreamRepoUrl}" 2>/dev/null || git remote add upstream "${upstreamRepoUrl}"`,
    `git remote set-url patch "${patchRepoUrl}" 2>/dev/null || git remote add patch "${patchRepoUrl}"`,
    'echo "PROGRESS:48"',
    `git -c http.proxy=http://192.168.2.1:17893 -c https.proxy=http://192.168.2.1:17893 fetch --filter=blob:none --force upstream main:refs/remotes/upstream/main "refs/tags/${upstreamTag}:refs/tags/${upstreamTag}"`,
    `git -c http.proxy=http://192.168.2.1:17893 -c https.proxy=http://192.168.2.1:17893 fetch --filter=blob:none --force patch "${patchBranch}:refs/remotes/patch/${patchBranch}"`,
    `TARGET_COMMIT="$(git rev-parse "refs/tags/${upstreamTag}^{commit}")"`,
    `PATCH_TIP="$(git rev-parse "refs/remotes/patch/${patchBranch}")"`,
    'mapfile -t PATCH_COMMITS < <(git rev-list --reverse "$PATCH_TIP" --not refs/remotes/upstream/main "$TARGET_COMMIT")',
    'git cherry-pick --abort >/dev/null 2>&1 || true',
    'git rebase --abort >/dev/null 2>&1 || true',
    'git checkout --force --detach "$TARGET_COMMIT"',
    'git reset --hard "$TARGET_COMMIT"',
    'git clean -fdx -e node_modules -e mobile/node_modules',
    'echo "PROGRESS:54"',
    'if [ "${#PATCH_COMMITS[@]}" -gt 0 ]; then',
    '  if ! git -c user.name="Orca Auto Builder" -c user.email="builder@localhost" cherry-pick --no-gpg-sign --empty=drop "${PATCH_COMMITS[@]}"; then',
    '    git cherry-pick --abort >/dev/null 2>&1 || true',
    `    exit ${PATCH_CONFLICT_EXIT_CODE}`,
    '  fi',
    'fi',
    'echo "PROGRESS:60"',
    'pnpm install --frozen-lockfile',
    'if [ -d mobile ]; then pnpm --dir mobile install --frozen-lockfile && pnpm --dir mobile run postinstall; fi',
    'echo "PROGRESS:68"',
    'export ORCA_BUILD_COMMIT="$TARGET_COMMIT"',
    'pnpm run build:packages',
    'pnpm run build:cli',
    'pnpm run build:electron-vite:parallel',
    'echo "PROGRESS:80"',
    'pnpm run build:web-from-renderer:manifest',
    'pnpm run build:mobile-web',
    'echo "PROGRESS:86"',
    `node config/scripts/cross-host-updater/pack-patched-asar.cjs --repo "$REPO_DIR" --out-resources "$OUT_RES" --version "${version}"`,
    'echo "REMOTE_RESOURCES:$OUT_RES"',
    'echo "PROGRESS:90"'
  ].join('\n')
}

async function runOmarchyBuildOverSsh({
  host,
  script,
  onProgress
}: {
  host: string
  script: string
  onProgress?: (percent: number) => void
}): Promise<{ remoteResourcesDir: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      '/usr/bin/ssh',
      ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', host, 'bash -s'],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    )
    let remoteResourcesDir = ''
    let tailLog = ''
    let lineBuffer = ''
    const processLine = (rawLine: string): void => {
      const trimmed = rawLine.trim()
      if (trimmed.startsWith('PROGRESS:')) {
        const pct = Number(trimmed.slice('PROGRESS:'.length))
        if (Number.isFinite(pct)) {
          onProgress?.(pct)
        }
      } else if (trimmed.startsWith('REMOTE_RESOURCES:')) {
        remoteResourcesDir = trimmed.slice('REMOTE_RESOURCES:'.length).trim()
      }
    }
    const appendLog = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      const text = chunk.toString('utf8')
      tailLog = (tailLog + text).slice(-4_000)
      if (stream === 'stdout') {
        lineBuffer += text
        const lines = lineBuffer.split('\n')
        lineBuffer = lines.pop() ?? ''
        for (const line of lines) {
          processLine(line)
        }
      }
    }

    child.stdout.on('data', (chunk: Buffer) => appendLog(chunk, 'stdout'))
    child.stderr.on('data', (chunk: Buffer) => appendLog(chunk, 'stderr'))
    child.on('error', (error) => {
      reject(new CrossHostMacBuildError('omarchy-unreachable', error.message))
    })
    child.on('close', (code) => {
      if (lineBuffer.trim()) {
        processLine(lineBuffer)
        lineBuffer = ''
      }
      if (code === PATCH_CONFLICT_EXIT_CODE) {
        reject(
          new CrossHostMacBuildError(
            'patch-conflict',
            '上游新版本改动了跨主机补丁挂载点，自动变基冲突，当前运行版本未受影响。'
          )
        )
        return
      }
      if (code !== 0 || !remoteResourcesDir) {
        reject(
          new CrossHostMacBuildError(
            'build-failed',
            `omarchy 远程融合编译失败 (exit ${String(code)}): ${tailLog.slice(-500)}`
          )
        )
        return
      }
      resolve({ remoteResourcesDir })
    })

    child.stdin.write(script)
    child.stdin.end()
  })
}

export async function synthesizeAndStageCrossHostMacBundle({
  version,
  extractedAppPath,
  versionWorkDir,
  config,
  onProgress
}: {
  version: string
  extractedAppPath: string
  versionWorkDir: string
  config: CrossHostMacUpdaterConfig
  onProgress?: (percent: number) => void
}): Promise<{ stagedAppPath: string }> {
  const host = await probeReachableOmarchyHost(config.omarchyHosts)
  onProgress?.(40)
  const upstreamTag =
    config.upstreamTagOverride ?? (version.startsWith('v') ? version : `v${version}`)
  const script = buildRemoteSynthesisScript({
    version,
    upstreamTag,
    upstreamRepoUrl: config.upstreamRepoUrl,
    patchRepoUrl: config.patchRepoUrl,
    patchBranch: config.patchBranch
  })

  const { remoteResourcesDir } = await runOmarchyBuildOverSsh({ host, script, onProgress })

  const syncedResourcesDir = join(versionWorkDir, 'patched-resources')
  rmSync(syncedResourcesDir, { recursive: true, force: true })
  mkdirSync(syncedResourcesDir, { recursive: true })

  await execFileAsync(
    '/usr/bin/rsync',
    [
      '-az',
      '-e',
      '/usr/bin/ssh -o BatchMode=yes',
      `${host}:${remoteResourcesDir}/`,
      `${syncedResourcesDir}/`
    ],
    { timeout: 180_000 }
  ).catch((error: unknown) => {
    throw new CrossHostMacBuildError(
      'build-failed',
      `拉取 omarchy 编译产物失败: ${error instanceof Error ? error.message : String(error)}`
    )
  })
  onProgress?.(94)

  const appResourcesDir = join(extractedAppPath, 'Contents', 'Resources')
  const dstAsar = join(appResourcesDir, 'app.asar')
  const srcAsar = join(syncedResourcesDir, 'app.asar')
  await execFileAsync('/bin/rm', ['-f', dstAsar], { timeout: 15_000 })
  await execFileAsync('/bin/cp', ['-c', srcAsar, dstAsar], { timeout: 30_000 }).catch(() =>
    execFileAsync('/bin/cp', [srcAsar, dstAsar], { timeout: 30_000 })
  )

  const srcUnpacked = join(syncedResourcesDir, 'app.asar.unpacked')
  const dstUnpacked = join(appResourcesDir, 'app.asar.unpacked')
  if (withNoAsar(() => existsSync(srcUnpacked))) {
    withNoAsar(() => mkdirSync(dstUnpacked, { recursive: true }))
    await execFileAsync(
      '/usr/bin/rsync',
      ['-a', '--delete', '--exclude', 'node_modules', `${srcUnpacked}/`, `${dstUnpacked}/`],
      { timeout: 60_000 }
    )
  }
  await execFileAsync('/bin/rm', ['-rf', syncedResourcesDir], { timeout: 30_000 })
  await updateAsarIntegrityAndSignMacBundle(extractedAppPath)
  onProgress?.(98)

  const finalVersionDir = join(config.stagingRootDir, version)
  mkdirSync(finalVersionDir, { recursive: true })
  const stagedAppPath = join(finalVersionDir, 'Orca.app')
  await execFileAsync('/bin/rm', ['-rf', stagedAppPath], { timeout: 30_000 })
  withNoAsar(() => renameSync(extractedAppPath, stagedAppPath))
  writeFileSync(
    join(finalVersionDir, 'ready.json'),
    `${JSON.stringify({ version, stagedAppPath, verifiedAt: Date.now() }, null, 2)}\n`,
    'utf8'
  )
  onProgress?.(100)
  return { stagedAppPath }
}
