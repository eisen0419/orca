import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { getBrowserViewportPreset } from '../../../../../shared/browser/guest-lifecycle/browser-viewport-presets'
import type { BrowserPage } from '../../../../../shared/browser/workspaces/browser-workspace-types'
import type { BrowserScreencastFrameMetadata } from '../../../../../shared/browser/screencast/browser-screencast-protocol'
import type { RemoteBrowserStreamLifecycle } from './remote-browser-stream-lifecycle'
import {
  areRemoteViewportSizesNear,
  type RemoteBrowserViewportSize
} from './remote-browser-stream-tokens'
import { fitRemoteViewportToHostCeiling } from './remote-browser-viewport-update-tracker'

export function useRemoteBrowserHostCeiling(args: {
  activeRuntimeEnvironmentId: string
  browserPageId: string
  viewportPresetId: NonNullable<BrowserPage['viewportPresetId']> | null
  remoteViewportRef: React.RefObject<HTMLDivElement | null>
  remoteViewportSizeRef: React.MutableRefObject<RemoteBrowserViewportSize | null>
  remoteViewportTimerRef: React.MutableRefObject<number | null>
  isActiveRef: React.RefObject<boolean>
  lifecycle: RemoteBrowserStreamLifecycle
  invalidateCssViewportSync: () => void
}): {
  readRemoteViewportSize: () => RemoteBrowserViewportSize | null
  readRemoteViewportSizeRef: React.RefObject<() => RemoteBrowserViewportSize | null>
  waitForRemoteViewportSize: () => Promise<RemoteBrowserViewportSize | null>
  noteDecodedFrameCeiling: (metadata: BrowserScreencastFrameMetadata) => void
} {
  const {
    activeRuntimeEnvironmentId,
    browserPageId,
    viewportPresetId,
    remoteViewportRef,
    remoteViewportSizeRef,
    remoteViewportTimerRef,
    isActiveRef,
    lifecycle,
    invalidateCssViewportSync
  } = args

  const hostCeilingRef = useRef<{ maxWidth: number; maxHeight: number }>({
    maxWidth: Number.POSITIVE_INFINITY,
    maxHeight: Number.POSITIVE_INFINITY
  })
  const viewportPresetIdRef = useRef(viewportPresetId)
  viewportPresetIdRef.current = viewportPresetId

  useEffect(() => {
    hostCeilingRef.current = {
      maxWidth: Number.POSITIVE_INFINITY,
      maxHeight: Number.POSITIVE_INFINITY
    }
  }, [activeRuntimeEnvironmentId, browserPageId])

  const rememberRemoteViewportSize = useCallback(
    (next: RemoteBrowserViewportSize): RemoteBrowserViewportSize => {
      const prev = remoteViewportSizeRef.current
      if (prev && areRemoteViewportSizesNear(prev, next)) {
        return prev
      }
      remoteViewportSizeRef.current = next
      return next
    },
    [remoteViewportSizeRef]
  )

  const readCurrentRemoteViewportSize = useCallback((): RemoteBrowserViewportSize | null => {
    const element = remoteViewportRef.current
    if (!element) {
      return null
    }
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) {
      return null
    }
    const preset = getBrowserViewportPreset(viewportPresetId)
    if (preset) {
      const { width, height, deviceScaleFactor, mobile } = preset
      return { width, height, device: { deviceScaleFactor, mobile } }
    }
    return fitRemoteViewportToHostCeiling(rect.width, rect.height, hostCeilingRef.current)
  }, [remoteViewportRef, viewportPresetId])

  const readRemoteViewportSize = useCallback((): RemoteBrowserViewportSize | null => {
    const next = readCurrentRemoteViewportSize()
    return next ? rememberRemoteViewportSize(next) : remoteViewportSizeRef.current
  }, [readCurrentRemoteViewportSize, rememberRemoteViewportSize, remoteViewportSizeRef])

  const readRemoteViewportSizeRef =
    useRef<() => RemoteBrowserViewportSize | null>(readRemoteViewportSize)
  useLayoutEffect(() => {
    readRemoteViewportSizeRef.current = readRemoteViewportSize
  }, [readRemoteViewportSize])

  const waitForRemoteViewportSize =
    useCallback(async (): Promise<RemoteBrowserViewportSize | null> => {
      for (let i = 0; i < 3; i += 1) {
        const next = readCurrentRemoteViewportSize()
        if (next) {
          return rememberRemoteViewportSize(next)
        }
        await new Promise<void>((r) => window.requestAnimationFrame(() => r()))
      }
      return readRemoteViewportSize()
    }, [readCurrentRemoteViewportSize, readRemoteViewportSize, rememberRemoteViewportSize])

  const noteDecodedFrameCeiling = useCallback(
    (metadata: BrowserScreencastFrameMetadata): void => {
      const requested = remoteViewportSizeRef.current
      const { deviceWidth, deviceHeight } = metadata
      if (
        viewportPresetIdRef.current ||
        !requested ||
        requested.device ||
        remoteViewportTimerRef.current !== null ||
        deviceWidth === undefined ||
        deviceHeight === undefined ||
        deviceWidth < 320 ||
        deviceHeight < 240
      ) {
        return
      }
      let ceilingTightened = false
      if (deviceWidth < requested.width - 4 && deviceWidth < hostCeilingRef.current.maxWidth) {
        hostCeilingRef.current.maxWidth = deviceWidth
        ceilingTightened = true
      }
      if (deviceHeight < requested.height - 4 && deviceHeight < hostCeilingRef.current.maxHeight) {
        hostCeilingRef.current.maxHeight = deviceHeight
        ceilingTightened = true
      }
      if (!ceilingTightened) {
        return
      }
      readRemoteViewportSizeRef.current()
      const pageId = lifecycle.tokens.remotePage
      if (pageId && isActiveRef.current && lifecycle.restartForViewport(pageId)) {
        invalidateCssViewportSync()
      }
    },
    [
      invalidateCssViewportSync,
      isActiveRef,
      lifecycle,
      remoteViewportSizeRef,
      remoteViewportTimerRef
    ]
  )

  return {
    readRemoteViewportSize,
    readRemoteViewportSizeRef,
    waitForRemoteViewportSize,
    noteDecodedFrameCeiling
  }
}
