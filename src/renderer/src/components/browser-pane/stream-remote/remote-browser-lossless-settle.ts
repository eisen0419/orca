import { useEffect, useRef } from 'react'
import { decodeBase64Bytes } from '@/lib/base64-bytes'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import type { BrowserScreenshotResult } from '../../../../../shared/browser/runtime/runtime-browser-contracts'
import type {
  BrowserScreencastFormat,
  BrowserScreencastFrameMetadata
} from '../../../../../shared/browser/screencast/browser-screencast-protocol'
import {
  decodeRemoteBrowserFrameUrl,
  type RemoteBrowserRuntimeTarget
} from './remote-browser-page-input-model'
import type { RemoteBrowserStreamLifecycle } from './remote-browser-stream-lifecycle'
import type { RemoteBrowserStreamToken } from './remote-browser-stream-tokens'

export const REMOTE_BROWSER_LOSSLESS_SETTLE_DELAY_MS = 150
export const REMOTE_BROWSER_LOSSLESS_SETTLE_MIN_INTERVAL_MS = 350

export type DecodedLosslessSettleImage = {
  url: string
  width: number
  height: number
}

export type RemoteBrowserLosslessSettleController = {
  noteLiveFrame: (
    token: RemoteBrowserStreamToken,
    metadata: BrowserScreencastFrameMetadata,
    format: BrowserScreencastFormat
  ) => void
  cancel: () => void
  dispose: () => void
}

export async function decodeLosslessPngBytesToObjectUrl(
  pngBytes: Uint8Array<ArrayBuffer>
): Promise<DecodedLosslessSettleImage> {
  const probe = new window.Image()
  const url = URL.createObjectURL(new Blob([pngBytes], { type: 'image/png' }))
  try {
    await decodeRemoteBrowserFrameUrl(url, probe)
    return {
      url,
      width: probe.naturalWidth,
      height: probe.naturalHeight
    }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}

/**
 * Upgrades the viewport to a 100% lossless 2x Retina PNG frame once motion pauses for 150ms.
 * Any newer live frame immediately bumps `liveEpoch` and supersedes in-flight captures with zero lag.
 */
export function createRemoteBrowserLosslessSettleController(deps: {
  settleDelayMs?: number
  minIntervalMs?: number
  now?: () => number
  isCurrentStreamToken: (token: RemoteBrowserStreamToken) => boolean
  readTarget: () => RemoteBrowserRuntimeTarget | null
  readWorktree: () => string
  readPageId: () => string | null
  captureLosslessPng: (args: {
    target: RemoteBrowserRuntimeTarget
    worktree: string
    pageId: string
  }) => Promise<BrowserScreenshotResult | null>
  decodePngBytes?: (pngBytes: Uint8Array<ArrayBuffer>) => Promise<DecodedLosslessSettleImage>
  revokeUrl?: (url: string) => void
  onSettledFrame: (url: string, metadata: BrowserScreencastFrameMetadata) => void
}): RemoteBrowserLosslessSettleController {
  const settleDelayMs = deps.settleDelayMs ?? REMOTE_BROWSER_LOSSLESS_SETTLE_DELAY_MS
  const minIntervalMs = deps.minIntervalMs ?? REMOTE_BROWSER_LOSSLESS_SETTLE_MIN_INTERVAL_MS
  const now = deps.now ?? (() => Date.now())
  const decodePngBytes = deps.decodePngBytes ?? decodeLosslessPngBytesToObjectUrl
  const revokeUrl = deps.revokeUrl ?? ((url: string) => URL.revokeObjectURL(url))

  let liveEpoch = 0
  let lastSettledAt = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const cancel = (): void => {
    liveEpoch += 1
    clearTimer()
  }

  const runSettleCapture = async (
    capturedEpoch: number,
    token: RemoteBrowserStreamToken,
    baseMetadata: BrowserScreencastFrameMetadata
  ): Promise<void> => {
    if (capturedEpoch !== liveEpoch || !deps.isCurrentStreamToken(token)) {
      return
    }
    const target = deps.readTarget()
    const pageId = deps.readPageId()
    const worktree = deps.readWorktree()
    if (!target || !pageId || !worktree) {
      return
    }
    let screenshot: BrowserScreenshotResult | null = null
    try {
      screenshot = await deps.captureLosslessPng({ target, worktree, pageId })
    } catch {
      return
    }
    if (
      !screenshot ||
      screenshot.format !== 'png' ||
      !screenshot.data ||
      capturedEpoch !== liveEpoch ||
      !deps.isCurrentStreamToken(token)
    ) {
      return
    }
    let decoded: DecodedLosslessSettleImage
    try {
      decoded = await decodePngBytes(decodeBase64Bytes(screenshot.data))
    } catch {
      return
    }
    if (capturedEpoch !== liveEpoch || !deps.isCurrentStreamToken(token)) {
      revokeUrl(decoded.url)
      return
    }
    lastSettledAt = now()
    deps.onSettledFrame(decoded.url, {
      ...baseMetadata,
      ...(decoded.width > 0 && decoded.height > 0
        ? { imageWidth: decoded.width, imageHeight: decoded.height }
        : {})
    })
  }

  return {
    noteLiveFrame(token, metadata, format) {
      liveEpoch += 1
      clearTimer()
      if (format === 'png' || !deps.isCurrentStreamToken(token)) {
        return
      }
      const capturedEpoch = liveEpoch
      const elapsedSinceLastSettle = lastSettledAt > 0 ? now() - lastSettledAt : minIntervalMs
      const cooldownRemaining = Math.max(0, minIntervalMs - elapsedSinceLastSettle)
      const waitMs = Math.max(settleDelayMs, cooldownRemaining)
      timer = setTimeout(() => {
        timer = null
        void runSettleCapture(capturedEpoch, token, metadata)
      }, waitMs)
    },
    cancel,
    dispose: cancel
  }
}

const NOOP_LOSSLESS_SETTLE_CONTROLLER: RemoteBrowserLosslessSettleController = {
  noteLiveFrame: () => {},
  cancel: () => {},
  dispose: () => {}
}

export function useRemoteBrowserLosslessSettle(args: {
  lifecycle: RemoteBrowserStreamLifecycle
  runtimeTargetRef: React.RefObject<() => RemoteBrowserRuntimeTarget | null>
  runtimeWorktreeRef: React.RefObject<string>
  imageRef: React.RefObject<HTMLImageElement | null>
  commitDecodedFrame: (url: string, metadata: BrowserScreencastFrameMetadata) => void
  enabled?: boolean
}): React.RefObject<RemoteBrowserLosslessSettleController> {
  const controllerRef = useRef<RemoteBrowserLosslessSettleController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = args.enabled
      ? createRemoteBrowserLosslessSettleController({
          isCurrentStreamToken: (candidate) =>
            args.lifecycle.tokens.isCurrentStreamToken(candidate),
          readTarget: () => args.runtimeTargetRef.current(),
          readWorktree: () => args.runtimeWorktreeRef.current,
          readPageId: () => args.lifecycle.tokens.remotePage,
          captureLosslessPng: ({ target, worktree, pageId }) =>
            callRuntimeRpc<BrowserScreenshotResult>(
              target,
              'browser.screenshot',
              { worktree, page: pageId, format: 'png' },
              { timeoutMs: 5_000, suppressFeatureInteraction: true, background: true }
            ),
          onSettledFrame: (settledUrl, settledMetadata) => {
            const imageNode = args.imageRef.current
            if (imageNode) {
              imageNode.src = settledUrl
            }
            args.commitDecodedFrame(settledUrl, settledMetadata)
          }
        })
      : NOOP_LOSSLESS_SETTLE_CONTROLLER
  }
  useEffect(() => {
    return () => {
      controllerRef.current?.dispose()
    }
  }, [])
  return controllerRef as React.RefObject<RemoteBrowserLosslessSettleController>
}
