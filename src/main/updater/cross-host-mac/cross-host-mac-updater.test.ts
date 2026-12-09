import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateStatus } from '../../../shared/updater/update-status-types'

const mockDownloadAndExtract = vi.fn()
const mockSynthesizeAndStage = vi.fn()

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '1.4.299',
    getPath: () => tmpdir(),
    quit: vi.fn()
  }
}))

vi.mock('../../startup/shell-environment/hydrate-shell-path', () => ({
  runWithLaunchPath: <T>(fn: () => T) => fn()
}))

vi.mock('../updater-lifecycle-diagnostics', () => ({
  recordUpdaterLifecycle: vi.fn()
}))

vi.mock('./cross-host-mac-release-download', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    downloadAndExtractOfficialMacApp: (...args: unknown[]) => mockDownloadAndExtract(...args)
  }
})

vi.mock('./cross-host-mac-omarchy-build', () => ({
  synthesizeAndStageCrossHostMacBundle: (...args: unknown[]) => mockSynthesizeAndStage(...args)
}))

import {
  buildAtomicMacBundleSwapScript,
  hasReadyCrossHostMacBuild,
  readReadyCrossHostMacBuild
} from './cross-host-mac-atomic-swap'
import { isMachOMagic, parsePreferredCodesignIdentity } from './cross-host-mac-codesign'
import { selectMacZipAssetFromManifest } from './cross-host-mac-release-download'
import {
  CrossHostMacBuildError,
  resolveInstalledMacAppBundlePath,
  withNoAsar
} from './cross-host-mac-updater-config'
import { crossHostMacUpdaterCoordinator } from './cross-host-mac-updater-coordinator'

describe('cross-host-mac updater pipeline', () => {
  let tempStagingDir = ''

  beforeEach(() => {
    tempStagingDir = mkdtempSync(join(tmpdir(), 'orca-crosshost-updater-test-'))
    process.env.ORCA_CROSS_HOST_STAGING_DIR = tempStagingDir
    mockDownloadAndExtract.mockReset()
    mockSynthesizeAndStage.mockReset()
  })

  afterEach(() => {
    delete process.env.ORCA_CROSS_HOST_STAGING_DIR
    rmSync(tempStagingDir, { recursive: true, force: true })
  })

  it('selects architecture-specific zip from latest-mac.yml manifest', () => {
    const sampleManifest = [
      'version: 1.4.300',
      'files:',
      '  - url: Orca-1.4.300-mac.zip',
      '    sha512: x64hash==',
      '    size: 1000',
      '  - url: Orca-1.4.300-arm64-mac.zip',
      '    sha512: arm64hash==',
      '    size: 2000'
    ].join('\n')

    expect(selectMacZipAssetFromManifest(sampleManifest, 'arm64')).toEqual({
      url: 'Orca-1.4.300-arm64-mac.zip',
      sha512: 'arm64hash==',
      size: 2000
    })
    expect(selectMacZipAssetFromManifest(sampleManifest, 'x64')).toEqual({
      url: 'Orca-1.4.300-mac.zip',
      sha512: 'x64hash==',
      size: 1000
    })
  })

  it('resolves outer .app bundle root from main and framework helper execPaths', () => {
    expect(resolveInstalledMacAppBundlePath('/Applications/Orca.app/Contents/MacOS/Orca')).toBe(
      '/Applications/Orca.app'
    )
    expect(
      resolveInstalledMacAppBundlePath(
        '/Users/test/dist/Orca-CrossHost.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'
      )
    ).toBe('/Users/test/dist/Orca-CrossHost.app')
    expect(resolveInstalledMacAppBundlePath('/usr/local/bin/node')).toBeNull()
  })

  it('temporarily sets process.noAsar = true inside withNoAsar and restores prior state even on throw', () => {
    Reflect.deleteProperty(process, 'noAsar')
    let duringCall: boolean | undefined
    const out = withNoAsar(() => {
      duringCall = process.noAsar
      return 42
    })
    expect(out).toBe(42)
    expect(duringCall).toBe(true)
    expect(process.noAsar).toBeUndefined()

    process.noAsar = false
    expect(() =>
      withNoAsar(() => {
        expect(process.noAsar).toBe(true)
        throw new Error('boom')
      })
    ).toThrow('boom')
    expect(process.noAsar).toBe(false)
    Reflect.deleteProperty(process, 'noAsar')
  })

  it('prefers real Apple Development or Developer ID identity over ad-hoc signing and detects Mach-O headers', () => {
    const sampleSecurityOut = [
      '  1) A733B4AA5C31C8AAE1DBC1486ED8D332763806EE "Apple Development: eisen0419@gmail.com (3L3V45PTY9)"',
      '     1 valid identities found'
    ].join('\n')
    expect(parsePreferredCodesignIdentity(sampleSecurityOut)).toBe(
      'A733B4AA5C31C8AAE1DBC1486ED8D332763806EE'
    )
    expect(parsePreferredCodesignIdentity('     0 valid identities found')).toBeNull()

    const arm64MachO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01])
    const shellScript = Buffer.from('#!/bin/s', 'utf8')
    expect(isMachOMagic(arm64MachO)).toBe(true)
    expect(isMachOMagic(shellScript)).toBe(false)
  })

  it('validates ready.json and staged app.asar presence before declaring build ready', () => {
    expect(hasReadyCrossHostMacBuild('1.4.300', tempStagingDir)).toBe(false)

    const appAsarDir = join(tempStagingDir, '1.4.300', 'Orca.app', 'Contents', 'Resources')
    mkdirSync(appAsarDir, { recursive: true })
    writeFileSync(join(appAsarDir, 'app.asar'), 'stub')
    writeFileSync(
      join(tempStagingDir, '1.4.300', 'ready.json'),
      JSON.stringify({
        version: '1.4.300',
        stagedAppPath: join(tempStagingDir, '1.4.300', 'Orca.app'),
        verifiedAt: 12345
      })
    )

    expect(hasReadyCrossHostMacBuild('1.4.300', tempStagingDir)).toBe(true)
    expect(readReadyCrossHostMacBuild('1.4.300', tempStagingDir)?.version).toBe('1.4.300')
    expect(buildAtomicMacBundleSwapScript()).toContain('codesign --verify --deep --strict')
  })

  it('stays completely silent during background synthesis and only notifies once 100% compiled', async () => {
    const statuses: UpdateStatus[] = []
    const readyVersions: string[] = []
    let finishBuild: (() => void) | null = null

    mockDownloadAndExtract.mockImplementation(
      async ({ onProgress }: { onProgress?: (pct: number) => void }) => {
        onProgress?.(25)
        return { extractedAppPath: join(tempStagingDir, 'extracted-Orca.app') }
      }
    )
    mockSynthesizeAndStage.mockImplementation(
      ({ onProgress }: { onProgress?: (pct: number) => void }) =>
        new Promise<{ stagedAppPath: string }>((resolve) => {
          onProgress?.(70)
          finishBuild = () => {
            onProgress?.(100)
            resolve({ stagedAppPath: join(tempStagingDir, '1.4.300', 'Orca.app') })
          }
        })
    )

    const outcome = crossHostMacUpdaterCoordinator.handleUpdateOffer({
      status: { state: 'available', version: '1.4.300', changelog: null },
      backgroundCheck: true,
      markReady: (v) => readyVersions.push(v),
      sendStatus: (next) => statuses.push(next),
      scheduleRetry: vi.fn()
    })

    expect(outcome).toBe('handled')
    await vi.waitFor(() => {
      expect(finishBuild).not.toBeNull()
    })
    // Zero premature available/downloading popups while compiling in background!
    expect(statuses).toEqual([])
    expect(crossHostMacUpdaterCoordinator.hasInFlightSynthesis()).toBe(true)

    finishBuild!()
    await vi.waitFor(() => {
      expect(statuses).toEqual([{ state: 'downloaded', version: '1.4.300', installOnQuit: true }])
    })
    expect(readyVersions).toEqual(['1.4.300'])
    expect(crossHostMacUpdaterCoordinator.hasInFlightSynthesis()).toBe(false)
  })

  it('retries quietly on transient omarchy sleep during silent background synthesis, but surfaces patch conflicts', async () => {
    const statuses: UpdateStatus[] = []
    const scheduleRetry = vi.fn()

    mockDownloadAndExtract.mockResolvedValue({
      extractedAppPath: join(tempStagingDir, 'extracted-Orca.app')
    })
    mockSynthesizeAndStage.mockRejectedValueOnce(
      new CrossHostMacBuildError('omarchy-unreachable', 'offline')
    )

    crossHostMacUpdaterCoordinator.handleUpdateOffer({
      status: { state: 'available', version: '1.4.301', changelog: null },
      backgroundCheck: true,
      markReady: vi.fn(),
      sendStatus: (next) => statuses.push(next),
      scheduleRetry
    })

    await vi.waitFor(() => {
      expect(scheduleRetry).toHaveBeenCalledTimes(1)
    })
    expect(statuses).toEqual([])

    mockSynthesizeAndStage.mockRejectedValueOnce(
      new CrossHostMacBuildError('patch-conflict', '挂载点冲突')
    )
    crossHostMacUpdaterCoordinator.handleUpdateOffer({
      status: { state: 'available', version: '1.4.302', changelog: null },
      backgroundCheck: true,
      markReady: vi.fn(),
      sendStatus: (next) => statuses.push(next),
      scheduleRetry
    })

    await vi.waitFor(() => {
      expect(statuses).toHaveLength(1)
    })
    expect(statuses[0]).toMatchObject({
      state: 'error',
      version: '1.4.302',
      message: '挂载点冲突'
    })
  })
})
