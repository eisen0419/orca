import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { CrossHostMacBuildError, withNoAsar } from './cross-host-mac-updater-config'

const execFileAsync = promisify(execFile)

type MacManifestFileEntry = {
  url: string
  sha512: string
  size?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function selectMacZipAssetFromManifest(
  manifestYaml: string,
  arch: string = process.arch
): MacManifestFileEntry {
  const parsed: unknown = parseYaml(manifestYaml)
  if (!isRecord(parsed) || !Array.isArray(parsed.files)) {
    throw new CrossHostMacBuildError('download-failed', 'Invalid latest-mac.yml manifest format')
  }

  const entries: MacManifestFileEntry[] = []
  for (const item of parsed.files) {
    if (!isRecord(item)) {
      continue
    }
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    const sha512 = typeof item.sha512 === 'string' ? item.sha512.trim() : ''
    const size = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : undefined
    if (url.endsWith('.zip') && sha512) {
      entries.push({ url, sha512, ...(size !== undefined ? { size } : {}) })
    }
  }

  const matched =
    arch === 'arm64'
      ? entries.find((entry) => entry.url.endsWith('-arm64-mac.zip'))
      : entries.find(
          (entry) => entry.url.endsWith('-mac.zip') && !entry.url.endsWith('-arm64-mac.zip')
        )

  const fallback = matched ?? entries[0]
  if (!fallback) {
    throw new CrossHostMacBuildError(
      'download-failed',
      `No compatible macOS zip asset found in latest-mac.yml for arch ${arch}`
    )
  }
  return fallback
}

export async function downloadAndExtractOfficialMacApp({
  version,
  releaseDownloadBaseUrl,
  workDir,
  onProgress
}: {
  version: string
  releaseDownloadBaseUrl: string
  workDir: string
  onProgress?: (percent: number) => void
}): Promise<{ extractedAppPath: string }> {
  const tag = version.startsWith('v') ? version : `v${version}`
  const manifestUrl = `${releaseDownloadBaseUrl}/${encodeURIComponent(tag)}/latest-mac.yml`
  const manifestRes = await fetch(manifestUrl, { redirect: 'follow' })
  if (!manifestRes.ok) {
    throw new CrossHostMacBuildError(
      'download-failed',
      `Failed to download latest-mac.yml (${manifestRes.status})`
    )
  }
  const manifestText = await manifestRes.text()
  const asset = selectMacZipAssetFromManifest(manifestText)

  const assetUrl = /^https?:\/\//i.test(asset.url)
    ? asset.url
    : `${releaseDownloadBaseUrl}/${encodeURIComponent(tag)}/${encodeURIComponent(asset.url)}`

  mkdirSync(workDir, { recursive: true })
  const zipPath = join(workDir, 'official-mac.zip')
  rmSync(zipPath, { force: true })

  const zipRes = await fetch(assetUrl, { redirect: 'follow' })
  if (!zipRes.ok || !zipRes.body) {
    throw new CrossHostMacBuildError(
      'download-failed',
      `Failed to download official macOS archive (${zipRes.status})`
    )
  }

  const expectedTotal =
    asset.size ??
    (Number(zipRes.headers.get('content-length') ?? '0') > 0
      ? Number(zipRes.headers.get('content-length'))
      : 0)

  const hash = createHash('sha512')
  let received = 0
  let lastReported = -1
  const outStream = createWriteStream(zipPath)
  const reader = zipRes.body.getReader()

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      hash.update(value)
      received += value.byteLength
      if (!outStream.write(value)) {
        await once(outStream, 'drain')
      }
      if (expectedTotal > 0 && onProgress) {
        const mapped = Math.min(35, Math.max(1, Math.round((received / expectedTotal) * 35)))
        if (mapped !== lastReported) {
          lastReported = mapped
          onProgress(mapped)
        }
      }
    }
    await new Promise<void>((resolve, reject) => {
      outStream.once('error', reject)
      outStream.end(() => resolve())
    })
  } catch (error: unknown) {
    outStream.destroy()
    rmSync(zipPath, { force: true })
    throw new CrossHostMacBuildError(
      'download-failed',
      `Official archive stream interrupted: ${error instanceof Error ? error.message : String(error)}`
    )
  }

  const actualSha512 = hash.digest('base64')
  if (actualSha512 !== asset.sha512) {
    rmSync(zipPath, { force: true })
    throw new CrossHostMacBuildError(
      'download-failed',
      'SHA-512 integrity check failed for downloaded official macOS archive'
    )
  }

  const extractDir = join(workDir, 'extracted')
  rmSync(extractDir, { recursive: true, force: true })
  mkdirSync(extractDir, { recursive: true })
  await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipPath, extractDir], {
    timeout: 180_000
  }).catch((error: unknown) => {
    throw new CrossHostMacBuildError(
      'download-failed',
      `Failed to unpack official macOS archive: ${error instanceof Error ? error.message : String(error)}`
    )
  })
  rmSync(zipPath, { force: true })

  const appName = readdirSync(extractDir).find((entry) => entry.endsWith('.app'))
  if (!appName) {
    throw new CrossHostMacBuildError(
      'download-failed',
      'No .app bundle found inside official archive'
    )
  }
  const extractedAppPath = join(extractDir, appName)
  if (!withNoAsar(() => existsSync(join(extractedAppPath, 'Contents', 'Resources', 'app.asar')))) {
    throw new CrossHostMacBuildError(
      'download-failed',
      'Official .app bundle is missing Contents/Resources/app.asar'
    )
  }
  onProgress?.(36)
  return { extractedAppPath }
}
