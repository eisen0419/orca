import { app } from 'electron'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { UpdateStatus } from '../../../shared/updater/update-status-types'
import { runWithLaunchPath } from '../../startup/shell-environment/hydrate-shell-path'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import {
  hasReadyCrossHostMacBuild,
  spawnDetachedCrossHostMacSwap
} from './cross-host-mac-atomic-swap'
import { synthesizeAndStageCrossHostMacBundle } from './cross-host-mac-omarchy-build'
import { downloadAndExtractOfficialMacApp } from './cross-host-mac-release-download'
import {
  CrossHostMacBuildError,
  isCrossHostCustomMacUpdaterActive,
  resolveCrossHostMacUpdaterConfig,
  withNoAsar
} from './cross-host-mac-updater-config'

type SendStatusFn = (status: UpdateStatus, options?: { force?: boolean }) => void

type InFlightJob = {
  version: string
  percent: number
  silent: boolean
  sendStatus: SendStatusFn
  markReady: (version: string) => void
  scheduleRetry: () => void
}

class CrossHostMacUpdaterCoordinator {
  private activeJob: InFlightJob | null = null
  private armedQuitSwapVersion: string | null = null

  hasInFlightSynthesis(): boolean {
    return this.activeJob !== null
  }

  revealInFlightBackgroundSynthesis(sendStatus: SendStatusFn): boolean {
    if (!this.activeJob) {
      return false
    }
    this.activeJob.silent = false
    this.activeJob.sendStatus = sendStatus
    sendStatus(
      {
        state: 'downloading',
        percent: this.activeJob.percent,
        version: this.activeJob.version
      },
      { force: true }
    )
    return true
  }

  handleUpdateOffer({
    status,
    backgroundCheck,
    markReady,
    sendStatus,
    scheduleRetry
  }: {
    status: Extract<UpdateStatus, { state: 'available' }>
    backgroundCheck: boolean
    markReady: (version: string) => void
    sendStatus: SendStatusFn
    scheduleRetry: () => void
  }): 'handled' | 'delegate-available' {
    const { version } = status
    if (hasReadyCrossHostMacBuild(version)) {
      markReady(version)
      sendStatus({ state: 'downloaded', version, installOnQuit: true }, { force: true })
      return 'handled'
    }

    if (this.activeJob?.version === version) {
      this.activeJob.sendStatus = sendStatus
      this.activeJob.markReady = markReady
      this.activeJob.scheduleRetry = scheduleRetry
      if (!backgroundCheck) {
        this.activeJob.silent = false
        sendStatus(
          { state: 'downloading', percent: this.activeJob.percent, version },
          { force: true }
        )
      }
      return 'handled'
    }

    if (backgroundCheck) {
      // User preference: compile & codesign 100% silently in the background first;
      // only notify once the merged custom app is completely ready to restart into.
      this.startSynthesisJob({
        version,
        silent: true,
        markReady,
        sendStatus,
        scheduleRetry
      })
      return 'handled'
    }

    return 'delegate-available'
  }

  startInteractiveDownload({
    version,
    markReady,
    sendStatus,
    scheduleRetry
  }: {
    version: string
    markReady: (version: string) => void
    sendStatus: SendStatusFn
    scheduleRetry: () => void
  }): void {
    if (hasReadyCrossHostMacBuild(version)) {
      markReady(version)
      sendStatus({ state: 'downloaded', version, installOnQuit: true }, { force: true })
      return
    }
    if (this.activeJob?.version === version) {
      this.activeJob.silent = false
      this.activeJob.sendStatus = sendStatus
      this.activeJob.markReady = markReady
      sendStatus(
        { state: 'downloading', percent: this.activeJob.percent, version },
        { force: true }
      )
      return
    }
    this.startSynthesisJob({
      version,
      silent: false,
      markReady,
      sendStatus,
      scheduleRetry
    })
  }

  armInstallAndScheduleQuit({ version, relaunch }: { version: string; relaunch: boolean }): void {
    this.armedQuitSwapVersion = version
    spawnDetachedCrossHostMacSwap({
      pid: process.pid,
      version,
      execPath: process.execPath,
      relaunch
    })
    setImmediate(() => {
      app.quit()
    })
  }

  scheduleSilentInstallOnNormalQuit(version: string): void {
    if (!version || this.armedQuitSwapVersion === version || !hasReadyCrossHostMacBuild(version)) {
      return
    }
    try {
      this.armedQuitSwapVersion = version
      spawnDetachedCrossHostMacSwap({
        pid: process.pid,
        version,
        execPath: process.execPath,
        relaunch: false
      })
    } catch {
      // Never block normal application quit if optional exit-time install cannot arm.
    }
  }

  private startSynthesisJob({
    version,
    silent,
    markReady,
    sendStatus,
    scheduleRetry
  }: {
    version: string
    silent: boolean
    markReady: (version: string) => void
    sendStatus: SendStatusFn
    scheduleRetry: () => void
  }): void {
    const job: InFlightJob = {
      version,
      percent: 0,
      silent,
      sendStatus,
      markReady,
      scheduleRetry
    }
    this.activeJob = job

    if (!job.silent) {
      job.sendStatus({ state: 'downloading', percent: 0, version }, { force: true })
    }

    const reportProgress = (percent: number): void => {
      if (this.activeJob !== job) {
        return
      }
      const clamped = Math.max(job.percent, Math.min(99, Math.round(percent)))
      job.percent = clamped
      if (!job.silent) {
        job.sendStatus({ state: 'downloading', percent: clamped, version })
      }
    }

    void runWithLaunchPath(async () => {
      const config = resolveCrossHostMacUpdaterConfig()
      const versionWorkDir = join(config.stagingRootDir, `.work-${version}`)
      withNoAsar(() => rmSync(versionWorkDir, { recursive: true, force: true }))
      mkdirSync(versionWorkDir, { recursive: true })

      try {
        recordUpdaterLifecycle('cross_host_mac_synthesis_started', {
          version,
          silent: job.silent
        })
        const { extractedAppPath } = await downloadAndExtractOfficialMacApp({
          version,
          releaseDownloadBaseUrl: config.releaseDownloadBaseUrl,
          workDir: versionWorkDir,
          onProgress: reportProgress
        })

        await synthesizeAndStageCrossHostMacBundle({
          version,
          extractedAppPath,
          versionWorkDir,
          config,
          onProgress: reportProgress
        })

        withNoAsar(() => rmSync(versionWorkDir, { recursive: true, force: true }))
        if (this.activeJob !== job) {
          return
        }
        this.activeJob = null
        recordUpdaterLifecycle('cross_host_mac_synthesis_ready', { version })
        job.markReady(version)
        job.sendStatus({ state: 'downloaded', version, installOnQuit: true }, { force: true })
      } catch (error) {
        withNoAsar(() => rmSync(versionWorkDir, { recursive: true, force: true }))
        if (this.activeJob !== job) {
          return
        }
        this.activeJob = null
        const code = error instanceof CrossHostMacBuildError ? error.code : 'build-failed'
        const message = error instanceof Error ? error.message : String(error)
        recordUpdaterLifecycle(
          'cross_host_mac_synthesis_failed',
          { version, code, silent: job.silent },
          { level: 'warn', message }
        )

        // Silent background attempts retry quietly on transient network/omarchy sleep;
        // only surface an error card if interactive or if upstream refactored our 7 patch hooks.
        if (job.silent && code !== 'patch-conflict') {
          job.scheduleRetry()
          return
        }
        job.sendStatus(
          {
            state: 'error',
            version,
            failurePhase: 'download',
            retryable: true,
            message
          },
          { force: true }
        )
      }
    })
  }
}

export const crossHostMacUpdaterCoordinator = new CrossHostMacUpdaterCoordinator()

export function invokePlatformQuitAndInstall(
  getAutoUpdater: () => { quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void },
  version: string,
  silent: boolean,
  relaunch: boolean
): void {
  if (isCrossHostCustomMacUpdaterActive()) {
    crossHostMacUpdaterCoordinator.armInstallAndScheduleQuit({ version, relaunch })
    return
  }
  runWithLaunchPath(() => getAutoUpdater().quitAndInstall(silent, relaunch))
}
