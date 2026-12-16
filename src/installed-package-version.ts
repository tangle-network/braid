import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

interface PackageDocument {
  readonly name?: unknown
  readonly version?: unknown
}

// The published package compiles its JavaScript dependencies in, and its build defines this as the
// version of each one it compiled (scripts/build-bundle.mjs). Unbundled code has no such global.
declare const __BRAID_BUNDLED_PACKAGE_VERSIONS__: Readonly<Record<string, string>> | undefined

const BUNDLED_VERSIONS =
  typeof __BRAID_BUNDLED_PACKAGE_VERSIONS__ === 'undefined'
    ? undefined
    : __BRAID_BUNDLED_PACKAGE_VERSIONS__

/**
 * The version of the package code this Braid runs: the version its build compiled in, else the
 * installed package's metadata beside its entry point, never a hand-kept constant.
 */
export function installedPackageVersion(packageName: string): string {
  const bundled = BUNDLED_VERSIONS?.[packageName]
  if (bundled !== undefined) return bundled
  const require = createRequire(import.meta.url)
  try {
    let directory = dirname(require.resolve(packageName))
    for (let depth = 0; depth < 4; depth += 1) {
      try {
        const document = JSON.parse(
          readFileSync(join(directory, 'package.json'), 'utf8'),
        ) as PackageDocument
        if (
          document.name === packageName &&
          typeof document.version === 'string' &&
          document.version.length > 0
        ) {
          return document.version
        }
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined
        if (code !== 'ENOENT') throw error
      }
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  } catch {
    // Evidence must say unavailable when installed metadata cannot be verified.
  }
  return 'unavailable'
}
