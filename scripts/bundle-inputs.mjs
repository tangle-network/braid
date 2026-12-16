import { execFileSync } from 'node:child_process'

// An install fetches only `dependencies`: the native bindings and the programs Braid starts as
// their own processes. The packages named in `bundleInputs` stay pinned in `devDependencies` and
// scripts/build-bundle.mjs compiles them into dist, so they ship as part of Braid's own files.

/** The packages package.json declares as compiled into dist, each pinned in devDependencies. */
export function bundleInputs(manifest) {
  const names = manifest.bundleInputs ?? []
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string'))
    throw new Error('package.json bundleInputs must be a list of package names')
  for (const name of names) {
    if (typeof manifest.devDependencies?.[name] !== 'string')
      throw new Error(`bundle input ${name} has no devDependencies pin`)
    if (manifest.dependencies?.[name] !== undefined)
      throw new Error(`bundle input ${name} is also an installed dependency`)
  }
  return names
}

/** Every package Braid ships with its pinned version: installed dependencies and bundle inputs. */
export function shippedVersions(manifest) {
  return {
    ...manifest.dependencies,
    ...Object.fromEntries(
      bundleInputs(manifest).map((name) => [name, manifest.devDependencies[name]]),
    ),
  }
}

/**
 * The installed package directories reachable from what Braid ships. pnpm prints a repeated
 * package's subtree once and a childless stub elsewhere, possibly under a development tool, so
 * every sighting is indexed before the walk starts from the shipped roots.
 */
export function shippedPackages(root, manifest) {
  const raw = execFileSync('pnpm', ['list', '--json', '--depth', 'Infinity'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
    maxBuffer: 256 * 1024 * 1024,
  })
  const [project] = JSON.parse(raw)
  const names = new Map()
  const children = new Map()
  const index = (dependencies) => {
    for (const [name, dependency] of Object.entries(dependencies ?? {})) {
      if (typeof dependency?.path !== 'string') continue
      names.set(dependency.path, name)
      const nested = { ...dependency.dependencies, ...dependency.optionalDependencies }
      if (Object.keys(nested).length === 0 || children.has(dependency.path)) continue
      children.set(dependency.path, nested)
      index(nested)
    }
  }
  const sections = [project?.dependencies, project?.optionalDependencies, project?.devDependencies]
  for (const section of sections) index(section)
  const shipped = new Set(Object.keys(shippedVersions(manifest)))
  const queue = sections
    .flatMap((section) => Object.entries(section ?? {}))
    .filter(([name, dependency]) => shipped.has(name) && typeof dependency?.path === 'string')
    .map(([, dependency]) => dependency.path)
  const reached = new Set()
  while (queue.length > 0) {
    const path = queue.pop()
    if (reached.has(path)) continue
    reached.add(path)
    for (const dependency of Object.values(children.get(path) ?? {}))
      if (typeof dependency?.path === 'string') queue.push(dependency.path)
  }
  return [...reached].map((path) => ({ name: names.get(path), path }))
}
