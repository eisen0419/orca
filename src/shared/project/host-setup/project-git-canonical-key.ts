import type { Repo } from '../../repository/repo-types'

export function normalizeGitCanonicalKey(value: string): string {
  return value
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase()
}

export function deriveCanonicalKeyFromRemoteUrl(remoteUrl: string): string {
  const sshMatch = remoteUrl.match(/^[^@\s/:]+@([^:]+):(.+?)(?:\.git)?$/i)
  if (sshMatch?.[1] && sshMatch[2]) {
    return normalizeGitCanonicalKey(`${sshMatch[1]}/${sshMatch[2]}`)
  }
  try {
    const url = new URL(remoteUrl)
    if (!['git:', 'git+ssh:', 'http:', 'https:', 'ssh:'].includes(url.protocol.toLowerCase())) {
      return ''
    }
    const host = url.protocol === 'http:' || url.protocol === 'https:' ? url.host : url.hostname
    return host && url.pathname ? normalizeGitCanonicalKey(`${host}${url.pathname}`) : ''
  } catch {
    return ''
  }
}

export function resolveNormalizedProjectGitRemoteIdentity(
  repo: Pick<Repo, 'gitRemoteIdentity'>
): NonNullable<Repo['gitRemoteIdentity']> | null {
  const identity = repo.gitRemoteIdentity
  if (!identity) {
    return null
  }
  const remoteUrl = typeof identity.remoteUrl === 'string' ? identity.remoteUrl.trim() : ''
  const rawCanonical = typeof identity.canonicalKey === 'string' ? identity.canonicalKey.trim() : ''
  const canonicalKey = rawCanonical
    ? normalizeGitCanonicalKey(rawCanonical)
    : remoteUrl
      ? deriveCanonicalKeyFromRemoteUrl(remoteUrl)
      : ''
  if (!canonicalKey) {
    return null
  }
  const remoteName =
    typeof identity.remoteName === 'string' && identity.remoteName.trim()
      ? identity.remoteName.trim()
      : 'origin'
  return { canonicalKey, remoteName, remoteUrl: remoteUrl || canonicalKey }
}
