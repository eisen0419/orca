import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CrossHostMacBuildError, withNoAsar } from './cross-host-mac-updater-config'

const execFileAsync = promisify(execFile)

const MACOS_ENTITLEMENTS_PLIST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
  '  <key>com.apple.security.automation.apple-events</key><true/>',
  '  <key>com.apple.security.device.audio-input</key><true/>',
  '  <key>com.apple.security.device.bluetooth</key><true/>',
  '  <key>com.apple.security.device.camera</key><true/>',
  '  <key>com.apple.security.device.usb</key><true/>',
  '  <key>com.apple.security.personal-information.addressbook</key><true/>',
  '  <key>com.apple.security.personal-information.calendars</key><true/>',
  '  <key>com.apple.security.personal-information.location</key><true/>',
  '  <key>com.apple.security.cs.allow-jit</key><true/>',
  '  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>',
  '  <key>com.apple.security.cs.disable-library-validation</key><true/>',
  '</dict>',
  '</plist>'
].join('\n')

export function parsePreferredCodesignIdentity(securityOutput: string): string | null {
  const candidates: { hash: string; label: string }[] = []
  for (const line of securityOutput.split('\n')) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/.exec(line)
    if (match?.[1] && match[2] && !line.includes('CSSMERR_')) {
      candidates.push({ hash: match[1], label: match[2] })
    }
  }
  if (candidates.length === 0) {
    return null
  }
  const preferred =
    candidates.find((c) => c.label.startsWith('Developer ID Application:')) ??
    candidates.find((c) => c.label.startsWith('Apple Development:')) ??
    candidates[0]
  return preferred?.hash ?? null
}

export async function resolveLocalMacSigningIdentity(): Promise<string> {
  const override = process.env.ORCA_CROSS_HOST_CODESIGN_IDENTITY?.trim()
  if (override) {
    return override
  }
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/security',
      ['find-identity', '-v', '-p', 'codesigning'],
      { timeout: 10_000 }
    )
    return parsePreferredCodesignIdentity(stdout) ?? '-'
  } catch {
    return '-'
  }
}

export function isMachOMagic(header: Buffer): boolean {
  if (header.byteLength < 8) {
    return false
  }
  const magic = header.readUInt32BE(0)
  if (
    magic === 0xfeedfacf ||
    magic === 0xcffaedfe ||
    magic === 0xfeedface ||
    magic === 0xcefaedfe
  ) {
    return true
  }
  // Universal fat Mach-O shares 0xcafebabe with Java class files; fat arches count is <= 8.
  if (magic === 0xcafebabe) {
    const nfatArch = header.readUInt32BE(4)
    return nfatArch >= 1 && nfatArch <= 8
  }
  return false
}

function isMachOFile(filePath: string): boolean {
  try {
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(8)
      const bytesRead = readSync(fd, buf, 0, 8, 0)
      return bytesRead === 8 && isMachOMagic(buf)
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

function collectMachOFilesInResources(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) {
    return acc
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'orcad-template' || entry.name === 'app.asar') {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectMachOFilesInResources(full, acc)
    } else if (entry.isFile() && isMachOFile(full)) {
      acc.push(full)
    }
  }
  return acc
}

export function computeElectronAsarHeaderSha256(asarPath: string): string {
  return withNoAsar(() => {
    const fd = openSync(asarPath, 'r')
    try {
      const lead = Buffer.alloc(16)
      if (readSync(fd, lead, 0, 16, 0) !== 16) {
        throw new Error('Truncated ASAR header lead')
      }
      const headerStringSize = lead.readUInt32LE(12)
      const headerBuf = Buffer.alloc(headerStringSize)
      if (readSync(fd, headerBuf, 0, headerStringSize, 16) !== headerStringSize) {
        throw new Error('Truncated ASAR header JSON payload')
      }
      return createHash('sha256').update(headerBuf).digest('hex')
    } finally {
      closeSync(fd)
    }
  })
}

export async function updateAsarIntegrityAndSignMacBundle(appBundlePath: string): Promise<void> {
  const asarPath = join(appBundlePath, 'Contents', 'Resources', 'app.asar')
  const infoPlistPath = join(appBundlePath, 'Contents', 'Info.plist')

  if (withNoAsar(() => existsSync(infoPlistPath) && existsSync(asarPath))) {
    const headerSha256 = computeElectronAsarHeaderSha256(asarPath)
    await execFileAsync(
      '/usr/libexec/PlistBuddy',
      ['-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${headerSha256}`, infoPlistPath],
      { timeout: 10_000 }
    ).catch(() => undefined)
  }

  await execFileAsync('/usr/bin/xattr', ['-cr', appBundlePath], { timeout: 30_000 }).catch(
    () => undefined
  )

  const identity = await resolveLocalMacSigningIdentity()
  const tempEntDir = mkdtempSync(join(tmpdir(), 'orca-codesign-ent-'))
  const entitlementsPath = join(tempEntDir, 'entitlements.plist')
  writeFileSync(entitlementsPath, `${MACOS_ENTITLEMENTS_PLIST}\n`, 'utf8')

  try {
    if (identity === '-') {
      await execFileAsync(
        '/usr/bin/codesign',
        ['--force', '--deep', '--sign', '-', appBundlePath],
        { timeout: 120_000 }
      )
    } else {
      const resourcesDir = join(appBundlePath, 'Contents', 'Resources')
      for (const machOPath of collectMachOFilesInResources(resourcesDir)) {
        await execFileAsync('/usr/bin/codesign', ['--force', '--sign', identity, machOPath], {
          timeout: 30_000
        })
      }

      const frameworksDir = join(appBundlePath, 'Contents', 'Frameworks')
      if (existsSync(frameworksDir)) {
        const fwEntries = readdirSync(frameworksDir)
        for (const name of fwEntries.filter((n) => n.endsWith('.framework'))) {
          await execFileAsync(
            '/usr/bin/codesign',
            ['--force', '--deep', '--sign', identity, join(frameworksDir, name)],
            { timeout: 60_000 }
          )
        }
        for (const name of fwEntries.filter((n) => n.endsWith('.app'))) {
          await execFileAsync(
            '/usr/bin/codesign',
            [
              '--force',
              '--deep',
              '--sign',
              identity,
              '--entitlements',
              entitlementsPath,
              join(frameworksDir, name)
            ],
            { timeout: 60_000 }
          )
        }
        for (const name of fwEntries.filter(
          (n) => !n.endsWith('.framework') && !n.endsWith('.app')
        )) {
          const candidate = join(frameworksDir, name)
          if (isMachOFile(candidate)) {
            await execFileAsync('/usr/bin/codesign', ['--force', '--sign', identity, candidate], {
              timeout: 30_000
            })
          }
        }
      }

      await execFileAsync(
        '/usr/bin/codesign',
        ['--force', '--sign', identity, '--entitlements', entitlementsPath, appBundlePath],
        { timeout: 120_000 }
      )
    }
  } catch (error: unknown) {
    throw new CrossHostMacBuildError(
      'codesign-failed',
      `本机应用重签名失败 (${identity}): ${error instanceof Error ? error.message : String(error)}`
    )
  } finally {
    rmSync(tempEntDir, { recursive: true, force: true })
  }

  await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundlePath], {
    timeout: 60_000
  }).catch((error: unknown) => {
    throw new CrossHostMacBuildError(
      'codesign-failed',
      `签名完整性校验未通过: ${error instanceof Error ? error.message : String(error)}`
    )
  })
}
