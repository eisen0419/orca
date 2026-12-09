import type { RemoteBrowserPageHandle } from '../../../store/slices/browser/browser-slice-contract'

type RestoredBrowserHandleSource = {
  // Optional: reachability can be observed before the browser slice has any handles to offer.
  remoteBrowserPageHandlesByPageId?: Record<string, RemoteBrowserPageHandle>
}

/** Paired remote browser pages always execute server-side; never attach a desktop client host lease. */
export async function ensureBrowserClientHostsForRestoredPages(
  _state: RestoredBrowserHandleSource
): Promise<void> {}

/** Paired remote browser pages remain server-hosted across reconnects. */
export async function ensureBrowserClientHostOnRuntimeContact(
  _state: RestoredBrowserHandleSource,
  _environmentId: string
): Promise<void> {}
