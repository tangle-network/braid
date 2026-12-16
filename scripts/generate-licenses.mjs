import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shippedPackages } from './bundle-inputs.mjs'

const root = new URL('../', import.meta.url)
const target = new URL('../THIRD_PARTY_LICENSES.json', import.meta.url)

// The inventory reads each shipped package's own manifest: the installed dependencies and every
// package compiled into dist (scripts/bundle-inputs.mjs). `pnpm licenses list` would be shorter,
// but it fails on a dependency installed from a release tarball URL
// (ERR_PNPM_MISSING_PACKAGE_INDEX_FILE, pnpm 11.24.0), which is how the CLI Bridge ships until it is
// on the registry. The manifest rules below are the ones pnpm's license scanner applies, so the
// committed file is unchanged for registry packages.
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
const installed = new Set(
  shippedPackages(fileURLToPath(root), manifest).map(({ path }) => path),
)

function manifestLicense(field) {
  if (Array.isArray(field)) {
    const types = field.map((entry) => entry?.type ?? entry?.name).filter(Boolean)
    return types.length > 1 ? `(${types.join(' OR ')})` : types[0]
  }
  if (typeof field === 'string') return field
  return field?.type
}

// pnpm lists the platform-specific optional binary beside its neutral base, so
// the inventory would differ by generating platform. Collapse every platform
// binary to one canonical name: darwin and linux check runs then produce the
// same committed file.
const PLATFORM_BINARY = /-(?:linux|darwin|win32)-(?:x64|arm64|ia32)(?:-(?:gnu|msvc))?$/u
const unique = new Map()
for (const path of installed) {
  // pnpm list also names optional binaries for other platforms, which were never installed.
  if (!existsSync(join(path, 'package.json'))) continue
  const manifest = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'))
  const entry = {
    license: manifestLicense(manifest.license) ?? manifestLicense(manifest.licenses) ?? 'Unknown',
    name: manifest.name.replace(PLATFORM_BINARY, '-platform-binary'),
    version: manifest.version,
  }
  unique.set(`${entry.name}@${entry.version}`, entry)
}
const packages = [...unique.values()].sort((left, right) =>
  `${left.name}@${left.version}`.localeCompare(`${right.name}@${right.version}`),
)
const output = `${JSON.stringify({ schemaVersion: 1, packages }, null, 2)}\n`

if (process.argv.includes('--check')) {
  const current = await readFile(target, 'utf8').catch(() => '')
  if (current !== output) {
    process.stderr.write('THIRD_PARTY_LICENSES.json is stale; run pnpm licenses:generate\n')
    process.exitCode = 1
  } else {
    process.stdout.write(`License inventory: ${packages.length} packages\n`)
  }
} else {
  await writeFile(target, output)
  process.stdout.write(`Wrote ${packages.length} package licenses\n`)
}
