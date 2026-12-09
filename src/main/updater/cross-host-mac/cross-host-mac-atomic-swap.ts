import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  CrossHostMacBuildError,
  resolveCrossHostMacUpdaterConfig,
  resolveInstalledMacAppBundlePath,
  withNoAsar
} from './cross-host-mac-updater-config'

type ReadyStagedRecord = {
  version: string
  stagedAppPath: string
  verifiedAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function readReadyCrossHostMacBuild(
  version: string,
  stagingRootDir = resolveCrossHostMacUpdaterConfig().stagingRootDir
): ReadyStagedRecord | null {
  if (!version) {
    return null
  }
  const versionDir = join(stagingRootDir, version)
  const readyJsonPath = join(versionDir, 'ready.json')
  if (!existsSync(readyJsonPath)) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(readyJsonPath, 'utf8'))
    if (!isRecord(parsed) || parsed.version !== version) {
      return null
    }
    const stagedAppPath =
      typeof parsed.stagedAppPath === 'string' ? parsed.stagedAppPath : join(versionDir, 'Orca.app')
    if (!withNoAsar(() => existsSync(join(stagedAppPath, 'Contents', 'Resources', 'app.asar')))) {
      return null
    }
    return {
      version,
      stagedAppPath,
      verifiedAt: typeof parsed.verifiedAt === 'number' ? parsed.verifiedAt : 0
    }
  } catch {
    return null
  }
}

export function hasReadyCrossHostMacBuild(
  version: string,
  stagingRootDir = resolveCrossHostMacUpdaterConfig().stagingRootDir
): boolean {
  return readReadyCrossHostMacBuild(version, stagingRootDir) !== null
}

export function buildAtomicMacBundleSwapScript(): string {
  return [
    '#!/bin/sh',
    'set -eu',
    'OLD_PID="$1"',
    'STAGED_APP="$2"',
    'TARGET_APP="$3"',
    'BACKUP_APP="$4"',
    'RELAUNCH="$5"',
    'BG_LAUNCH="$6"',
    'LOG_FILE="$7"',
    'exec >>"$LOG_FILE" 2>&1',
    'echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Waiting for PID $OLD_PID to exit..."',
    'i=0',
    'while kill -0 "$OLD_PID" 2>/dev/null; do',
    '  i=$((i + 1))',
    '  if [ "$i" -ge 300 ]; then',
    '    echo "Timed out waiting for PID $OLD_PID; aborting swap"',
    '    exit 1',
    '  fi',
    '  sleep 0.1',
    'done',
    '/usr/bin/codesign --verify --deep --strict "$STAGED_APP"',
    'TARGET_DIR="$(dirname "$TARGET_APP")"',
    'TMP_DEST="$TARGET_DIR/.orca-crosshost-updating-$$.app"',
    'rm -rf "$TMP_DEST"',
    '/usr/bin/ditto "$STAGED_APP" "$TMP_DEST"',
    '/usr/bin/xattr -cr "$TMP_DEST" 2>/dev/null || true',
    '/usr/bin/codesign --verify --deep --strict "$TMP_DEST"',
    'rm -rf "$BACKUP_APP"',
    'if [ -d "$TARGET_APP" ]; then',
    '  mv "$TARGET_APP" "$BACKUP_APP"',
    'fi',
    'if ! mv "$TMP_DEST" "$TARGET_APP"; then',
    '  if [ -d "$BACKUP_APP" ] && [ ! -d "$TARGET_APP" ]; then',
    '    mv "$BACKUP_APP" "$TARGET_APP"',
    '  fi',
    '  exit 1',
    'fi',
    'rm -rf "$(dirname "$STAGED_APP")" 2>/dev/null || true',
    'echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Installed $TARGET_APP"',
    'if [ "$RELAUNCH" = "1" ]; then',
    '  if [ "$BG_LAUNCH" = "1" ]; then',
    '    BIN_NAME="$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$TARGET_APP/Contents/Info.plist" 2>/dev/null || echo Orca)"',
    '    ORCA_BACKGROUND_LAUNCH=1 "$TARGET_APP/Contents/MacOS/$BIN_NAME" >/dev/null 2>&1 &',
    '  else',
    '    /usr/bin/open -a "$TARGET_APP"',
    '  fi',
    'fi'
  ].join('\n')
}

export function spawnDetachedCrossHostMacSwap({
  pid = process.pid,
  version,
  execPath = process.execPath,
  relaunch,
  stagingRootDir = resolveCrossHostMacUpdaterConfig().stagingRootDir
}: {
  pid?: number
  version: string
  execPath?: string
  relaunch: boolean
  stagingRootDir?: string
}): void {
  const ready = readReadyCrossHostMacBuild(version, stagingRootDir)
  if (!ready) {
    throw new CrossHostMacBuildError(
      'build-failed',
      `未找到已完成编译与签名的 v${version} 升级包，请重新检查更新。`
    )
  }
  const targetAppPath = resolveInstalledMacAppBundlePath(execPath)
  if (!targetAppPath) {
    throw new CrossHostMacBuildError(
      'build-failed',
      `无法从当前执行路径解析 macOS .app 应用包根目录: ${execPath}`
    )
  }

  const appBase = basename(targetAppPath, '.app')
  const backupAppPath = join(dirname(targetAppPath), `${appBase}-Previous.app`)
  mkdirSync(stagingRootDir, { recursive: true })
  const scriptPath = join(stagingRootDir, `apply-swap-${version}.sh`)
  const logPath = join(stagingRootDir, 'swap-install.log')
  writeFileSync(scriptPath, `${buildAtomicMacBundleSwapScript()}\n`, 'utf8')
  chmodSync(scriptPath, 0o755)

  const bgLaunch = process.env.ORCA_BACKGROUND_LAUNCH === '1' ? '1' : '0'
  const child = spawn(
    '/bin/sh',
    [
      scriptPath,
      String(pid),
      ready.stagedAppPath,
      targetAppPath,
      backupAppPath,
      relaunch ? '1' : '0',
      bgLaunch,
      logPath
    ],
    {
      detached: true,
      stdio: 'ignore'
    }
  )
  child.unref()
}
