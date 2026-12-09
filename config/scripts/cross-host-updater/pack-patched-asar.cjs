#!/usr/bin/env node
'use strict'

const {
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync
} = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join, normalize, relative, resolve, sep } = require('node:path')

function parseArgs(argv) {
  const parsed = { repo: process.cwd(), outResources: '', version: '' }
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i]
    const next = argv[i + 1]
    if (flag === '--repo' && next) {
      parsed.repo = resolve(next)
      i += 1
    } else if (flag === '--out-resources' && next) {
      parsed.outResources = resolve(next)
      i += 1
    } else if (flag === '--version' && next) {
      parsed.version = next.trim()
      i += 1
    }
  }
  if (!parsed.outResources || !parsed.version) {
    throw new Error(
      'Usage: pack-patched-asar.cjs --repo <dir> --out-resources <dir> --version <X.Y.Z>'
    )
  }
  return parsed
}

function toPosix(relPath) {
  return relPath.split(sep).join('/')
}

function loadRepoModule(repoDir, specifier) {
  return require(require.resolve(specifier, { paths: [repoDir] }))
}

function buildExcluder(minimatchFn, filePatterns) {
  const negations = (Array.isArray(filePatterns) ? filePatterns : [])
    .filter((entry) => typeof entry === 'string' && entry.startsWith('!'))
    .map((entry) => entry.slice(1))
  return (relPosix) =>
    negations.some(
      (pattern) =>
        minimatchFn(relPosix, pattern, { dot: true }) ||
        minimatchFn(`${relPosix}/`, pattern, { dot: true })
    )
}

function buildUnpackMatcher(minimatchFn, unpackPatterns) {
  const patterns = Array.isArray(unpackPatterns)
    ? unpackPatterns.filter((entry) => typeof entry === 'string')
    : []
  return (relPosix) => patterns.some((pattern) => minimatchFn(relPosix, pattern, { dot: true }))
}

function copyFilteredTree(srcRoot, dstRoot, relDir, isExcluded) {
  const currentSrc = relDir ? join(srcRoot, relDir) : srcRoot
  if (!existsSync(currentSrc)) {
    return
  }
  for (const entry of readdirSync(currentSrc, { withFileTypes: true })) {
    const relChild = relDir ? join(relDir, entry.name) : entry.name
    const relPosix = toPosix(relChild)
    if (isExcluded(relPosix)) {
      continue
    }
    const srcPath = join(srcRoot, relChild)
    const dstPath = join(dstRoot, relChild)
    if (entry.isDirectory()) {
      copyFilteredTree(srcRoot, dstRoot, relChild, isExcluded)
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      mkdirSync(dirname(dstPath), { recursive: true })
      cpSync(srcPath, dstPath, { verbatimSymlinks: true })
    }
  }
}

function collectStageEntries(stageDir, currentDir = stageDir, acc = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = normalize(join(currentDir, entry.name))
    acc.push(fullPath)
    if (entry.isDirectory()) {
      collectStageEntries(stageDir, fullPath, acc)
    }
  }
  return acc
}

async function packStageToAsar({ repoDir, stageDir, outAsarPath, isUnpacked }) {
  const { Filesystem } = loadRepoModule(repoDir, '@electron/asar/lib/filesystem')
  const disk = loadRepoModule(repoDir, '@electron/asar/lib/disk')
  const normalizedSrc = normalize(stageDir)
  const normalizedDest = normalize(outAsarPath)
  const filesystem = new Filesystem(normalizedSrc)
  const allEntries = collectStageEntries(normalizedSrc)
  const metadata = {}
  const files = []
  const links = []

  for (const fullPath of allEntries) {
    const stat = lstatSync(fullPath)
    const relPosix = toPosix(relative(normalizedSrc, fullPath))
    if (stat.isDirectory()) {
      // Never mark ancestor directories unpacked: @electron/asar forces every child of an unpacked
      // directory to `"unpacked": true` in the header even if `files` did not copy that child.
      metadata[fullPath] = { type: 'directory', stat, unpacked: false }
      filesystem.insertDirectory(fullPath, false)
    } else if (stat.isSymbolicLink()) {
      const unpack = isUnpacked(relPosix)
      metadata[fullPath] = { type: 'link', stat, unpacked: unpack }
      links.push({ filename: fullPath, unpack })
      filesystem.insertLink(fullPath, unpack)
    } else if (stat.isFile()) {
      const unpack = isUnpacked(relPosix)
      metadata[fullPath] = { type: 'file', stat, unpacked: unpack }
      files.push({ filename: fullPath, unpack })
      await filesystem.insertFile(fullPath, () => createReadStream(fullPath), unpack, {
        type: 'file',
        stat
      })
    }
  }

  mkdirSync(dirname(normalizedDest), { recursive: true })
  await disk.writeFilesystem(normalizedDest, filesystem, { files, links }, metadata)
}

async function main() {
  const { repo, outResources, version } = parseArgs(process.argv)
  const minimatchMod = loadRepoModule(repo, 'minimatch')
  const minimatchFn =
    typeof minimatchMod === 'function' ? minimatchMod : minimatchMod.minimatch
  const builderConfig = require(join(repo, 'config', 'electron-builder.config.cjs'))
  const isExcluded = buildExcluder(minimatchFn, builderConfig.files)
  const isUnpacked = buildUnpackMatcher(minimatchFn, builderConfig.asarUnpack)

  const stageRoot = mkdtempSync(join(tmpdir(), 'orca-crosshost-asar-stage-'))
  try {
    const allowedOutEntries = [
      'cli',
      'main',
      'mobile-web',
      'package.json',
      'preload',
      'renderer',
      'shared'
    ]
    for (const name of allowedOutEntries) {
      const relPath = join('out', name)
      const srcPath = join(repo, relPath)
      if (!existsSync(srcPath)) {
        continue
      }
      if (lstatSync(srcPath).isDirectory()) {
        copyFilteredTree(repo, stageRoot, relPath, isExcluded)
      } else if (!isExcluded(toPosix(relPath))) {
        mkdirSync(dirname(join(stageRoot, relPath)), { recursive: true })
        cpSync(srcPath, join(stageRoot, relPath))
      }
    }

    copyFilteredTree(repo, stageRoot, 'resources', isExcluded)
    for (const rootFile of ['LICENSE', '.coderabbit.yaml']) {
      const srcFile = join(repo, rootFile)
      if (existsSync(srcFile) && !isExcluded(rootFile)) {
        cpSync(srcFile, join(stageRoot, rootFile))
      }
    }

    const rawPkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
    delete rawPkg.scripts
    delete rawPkg.devDependencies
    rawPkg.version = version
    writeFileSync(join(stageRoot, 'package.json'), `${JSON.stringify(rawPkg, null, 2)}\n`, 'utf8')

    rmSync(outResources, { recursive: true, force: true })
    mkdirSync(outResources, { recursive: true })
    const outAsarPath = join(outResources, 'app.asar')
    await packStageToAsar({
      repoDir: repo,
      stageDir: stageRoot,
      outAsarPath,
      isUnpacked
    })

    const { verifyPackagedDaemonEntryBoots } = require(
      join(
        repo,
        'config',
        'scripts',
        'desktop-distribution',
        'runtime-verification',
        'verify-packaged-daemon-entry.cjs'
      )
    )
    const { verifyPackagedMainChunks } = require(
      join(
        repo,
        'config',
        'scripts',
        'desktop-distribution',
        'runtime-verification',
        'verify-packaged-main-chunks.cjs'
      )
    )
    const tempNodeModulesLink = join(outResources, 'node_modules')
    const repoNodeModules = join(repo, 'node_modules')
    if (existsSync(repoNodeModules) && !existsSync(tempNodeModulesLink)) {
      require('node:fs').symlinkSync(repoNodeModules, tempNodeModulesLink, 'dir')
    }
    try {
      verifyPackagedDaemonEntryBoots(outResources)
      verifyPackagedMainChunks(outResources)
    } finally {
      rmSync(tempNodeModulesLink, { force: true })
    }

    const asarBytes = lstatSync(outAsarPath).size
    void readlinkSync
    console.log(JSON.stringify({ ok: true, version, asarBytes, outAsarPath }))
  } finally {
    rmSync(stageRoot, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error))
  process.exit(1)
})
