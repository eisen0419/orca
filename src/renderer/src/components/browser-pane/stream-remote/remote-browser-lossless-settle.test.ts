import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BrowserScreencastOpcode,
  decodeBrowserScreencastControlMessage,
  encodeBrowserScreencastFrame
} from '../../../../../shared/browser/screencast/browser-screencast-protocol'
import { createRemoteBrowserLosslessSettleController } from './remote-browser-lossless-settle'
import { createRemoteBrowserScreencastControlChannel } from './remote-browser-screencast-control'
import type { RemoteBrowserStreamToken } from './remote-browser-stream-tokens'

const TOKEN: RemoteBrowserStreamToken = {
  tabId: 'tab-1',
  environmentId: 'env-remote',
  remotePageId: 'remote-page-1',
  generation: 1,
  operationGeneration: 1
}

describe('remote browser Retina lossless settle & 0ms binary ACK', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces motion bursts with zero extra RPCs and upgrades to a 100% lossless PNG frame 150ms after motion stops', async () => {
    const captureLosslessPng = vi.fn(async () => ({
      format: 'png' as const,
      data: btoa('PNGDATA')
    }))
    const decodePngBytes = vi.fn(async () => ({
      url: 'blob:lossless-retina-png',
      width: 2880,
      height: 1800
    }))
    const onSettledFrame = vi.fn()
    let currentTime = 1_000

    const controller = createRemoteBrowserLosslessSettleController({
      settleDelayMs: 150,
      minIntervalMs: 350,
      now: () => currentTime,
      isCurrentStreamToken: (candidate) => candidate.generation === TOKEN.generation,
      readTarget: () => ({ kind: 'environment', environmentId: 'env-remote' }),
      readWorktree: () => 'wt-remote',
      readPageId: () => 'remote-page-1',
      captureLosslessPng,
      decodePngBytes,
      revokeUrl: vi.fn(),
      onSettledFrame
    })

    // Rapid scrolling frames within 150ms must not trigger PNG capture.
    controller.noteLiveFrame(TOKEN, { deviceWidth: 1440, deviceHeight: 900 }, 'jpeg')
    currentTime += 60
    await vi.advanceTimersByTimeAsync(60)
    controller.noteLiveFrame(TOKEN, { deviceWidth: 1440, deviceHeight: 900 }, 'jpeg')
    currentTime += 80
    await vi.advanceTimersByTimeAsync(80)
    expect(captureLosslessPng).not.toHaveBeenCalled()

    // Motion pauses for 150ms -> lossless Retina PNG capture fires and commits.
    currentTime += 150
    await vi.advanceTimersByTimeAsync(150)

    expect(captureLosslessPng).toHaveBeenCalledTimes(1)
    expect(captureLosslessPng).toHaveBeenCalledWith({
      target: { kind: 'environment', environmentId: 'env-remote' },
      worktree: 'wt-remote',
      pageId: 'remote-page-1'
    })
    expect(onSettledFrame).toHaveBeenCalledWith('blob:lossless-retina-png', {
      deviceWidth: 1440,
      deviceHeight: 900,
      imageWidth: 2880,
      imageHeight: 1800
    })
  })

  it('discards an in-flight PNG settle and revokes its blob URL if a newer live frame arrives before commit', async () => {
    let resolveDecode!: (value: { url: string; width: number; height: number }) => void
    const revokeUrl = vi.fn()
    const onSettledFrame = vi.fn()

    const controller = createRemoteBrowserLosslessSettleController({
      settleDelayMs: 150,
      isCurrentStreamToken: () => true,
      readTarget: () => ({ kind: 'environment', environmentId: 'env-remote' }),
      readWorktree: () => 'wt-remote',
      readPageId: () => 'remote-page-1',
      captureLosslessPng: async () => ({ format: 'png', data: btoa('PNG') }),
      decodePngBytes: () =>
        new Promise((resolve) => {
          resolveDecode = resolve
        }),
      revokeUrl,
      onSettledFrame
    })

    controller.noteLiveFrame(TOKEN, { deviceWidth: 1200, deviceHeight: 800 }, 'jpeg')
    await vi.advanceTimersByTimeAsync(150)

    // A fresh live motion frame arrives while PNG decode is in flight!
    controller.noteLiveFrame(TOKEN, { deviceWidth: 1200, deviceHeight: 800 }, 'jpeg')
    resolveDecode({ url: 'blob:stale-png', width: 2400, height: 1600 })
    await Promise.resolve()
    await Promise.resolve()

    expect(onSettledFrame).not.toHaveBeenCalled()
    expect(revokeUrl).toHaveBeenCalledWith('blob:stale-png')
    controller.dispose()
  })

  it('flushes binary ACKs within 2ms instead of waiting 32ms on higher-RTT links', async () => {
    const sentAcks: number[] = []
    const control = createRemoteBrowserScreencastControlChannel({
      target: { kind: 'environment', environmentId: 'env-remote' },
      isCurrent: () => true
    })
    control.onReady('sub-1', true)
    control.attachBinarySender((bytes) => {
      const decoded = decodeBrowserScreencastControlMessage(bytes)
      if (decoded?.opcode === BrowserScreencastOpcode.Ack) {
        sentAcks.push(decoded.seq)
      }
    })

    for (const seq of [1, 2]) {
      const frame = encodeBrowserScreencastFrame({
        opcode: BrowserScreencastOpcode.Frame,
        seq,
        format: 'jpeg',
        metadata: { deviceWidth: 1440, deviceHeight: 900 },
        image: new Uint8Array([1, 2, 3])
      })
      control.noteFrame(frame)
    }
    expect(sentAcks).toEqual([1])
    await vi.advanceTimersByTimeAsync(2)
    expect(sentAcks).toEqual([1, 2])
    control.dispose()
  })
})
