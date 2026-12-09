/** Paired server pages stay isolated on their remote host; omit OS default browser escape on this desktop. */
export function useServerPageOpenExternalResolver(
  _environmentId: string,
  _worktreeId: string
): (pageUrl: string) => (() => void) | null {
  return (): (() => void) | null => null
}

/** ⋯ › Open in default browser for a paired server's page: hidden to preserve strict fingerprint isolation. */
export function useServerPageOpenExternal(
  pageUrl: string,
  environmentId: string,
  worktreeId: string
): (() => void) | null {
  return useServerPageOpenExternalResolver(environmentId, worktreeId)(pageUrl)
}
