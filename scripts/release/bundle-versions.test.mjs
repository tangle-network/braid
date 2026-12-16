// The bundle compiles each package at the one version the lockfile resolves for what Braid bundles.
// 0.3.33 compiled agent-core 1.0.3 and 1.0.5 and harness-sessions 1.0.17 and 1.0.22, where an
// unbundled install of 0.3.32 resolved one copy of each, at 1.0.7 and 1.0.26. The overrides in
// pnpm-workspace.yaml move them forward; this check reads the packages the bundle step wrote to
// dist/THIRD_PARTY_LICENSES.txt, which `pnpm test` builds first.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repository = fileURLToPath(new URL('../../', import.meta.url))

const bareVersion = (version) => version.split('(')[0]

/** Every name and version the lockfile reaches from the bundle inputs, which are its roots. */
function lockfileVersions(lockText, roots) {
  const importer = lockText.slice(lockText.indexOf('\nimporters:'), lockText.indexOf('\npackages:'))
  const snapshots = lockText.slice(lockText.indexOf('\nsnapshots:'))
  const edges = new Map()
  for (const block of snapshots.split(/\n(?= {2}\S)/u).slice(1)) {
    const [head, ...lines] = block.split('\n')
    const key = head
      .trim()
      .replace(/:( \{\})?$/u, '')
      .replace(/^'|'$/gu, '')
    const dependencies = []
    for (const line of lines) {
      const match = /^ {6}'?([^':]+)'?: '?([^'\s]+)'?$/u.exec(line)
      if (match) dependencies.push(`${match[1]}@${match[2]}`)
    }
    edges.set(key, dependencies)
  }
  const queue = roots.map((name) => {
    const quoted = name.startsWith('@') ? `'${name}'` : name
    const start = importer.indexOf(`\n      ${quoted}:\n`)
    assert.ok(start !== -1, `${name} has no lockfile importer entry`)
    const version = /\n {8}version: ([^\n]+)/u.exec(importer.slice(start + 1))
    assert.ok(version, `${name} has no locked version`)
    return `${name}@${version[1]}`
  })
  const reached = new Set()
  const versions = new Map()
  while (queue.length > 0) {
    const key = queue.pop()
    if (reached.has(key)) continue
    reached.add(key)
    const at = key.slice(0, key.indexOf('(') === -1 ? undefined : key.indexOf('(')).lastIndexOf('@')
    const name = key.slice(0, at)
    versions.set(name, (versions.get(name) ?? new Set()).add(bareVersion(key.slice(at + 1))))
    queue.push(...(edges.get(key) ?? []))
  }
  return versions
}

/** The packages the bundle compiled in, as the bundle step names them in its license file. */
function bundledVersions(licenseText) {
  const versions = new Map()
  for (const [, name, version] of licenseText.matchAll(/^==== (.+)@([^@\s]+) \(.*\) ====$/gmu))
    versions.set(name, (versions.get(name) ?? new Set()).add(version))
  return versions
}

function versionSkew(bundled, resolved) {
  const problems = []
  for (const [name, versions] of bundled) {
    const locked = resolved.get(name)
    const listed = (set) => [...set].sort().join(' and ')
    if (locked === undefined) {
      problems.push(`${name} is compiled in, but no bundle input reaches it in the lockfile`)
      continue
    }
    if (versions.size > 1) problems.push(`${name} is compiled in at ${listed(versions)}`)
    if (locked.size > 1) problems.push(`the lockfile resolves ${name} at ${listed(locked)}`)
    for (const version of versions)
      if (!locked.has(version))
        problems.push(`${name}@${version} is compiled in; the lockfile resolves ${listed(locked)}`)
  }
  return problems
}

test('the bundle compiles each package at the one version the lockfile resolves', async () => {
  const manifest = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8'))
  const resolved = lockfileVersions(
    await readFile(join(repository, 'pnpm-lock.yaml'), 'utf8'),
    manifest.bundleInputs,
  )
  const bundled = bundledVersions(
    await readFile(join(repository, 'dist', 'THIRD_PARTY_LICENSES.txt'), 'utf8'),
  )
  assert.ok(bundled.size > 0, 'the bundle names no compiled-in package')
  assert.deepEqual(versionSkew(bundled, resolved), [])
})
