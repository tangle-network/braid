// Compiles Braid and its pure-JavaScript dependencies into dist, so `npm install` resolves and
// fetches only what cannot be bundled: the packages in package.json `dependencies`. tsc emits the
// declarations; this script emits every JavaScript file the package ships.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, transform } from 'esbuild'
import { bundleInputs, shippedPackages } from './bundle-inputs.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = join(root, 'dist')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const fromRoot = createRequire(join(root, 'package.json'))

// The package's own entries: the binary, the two exports, and the startup modules.
const PACKAGE_ENTRIES = [
  'bin/braid',
  'index',
  'views/headless/protocol',
  'startup/durable-runtime',
  'startup/preview-runtime',
  'startup/terminal-runtime',
]
// Modules this repository's scripts import by path from a built or installed package. The build
// fails when a script names a dist module the bundle does not emit.
const SCRIPT_ENTRIES = [
  'adapters/analysis/managed-analysis-runtime', // scripts/analysis/managed-uv.test.mjs
  'adapters/connections/local-cli-bridge-launcher', // scripts/release/first-turn.mjs
  'adapters/credentials/memory', // scripts/capture-run-focus.mjs
  'adapters/persistence/safe-file', // scripts/release/storage-smoke-child.mjs
  'adapters/runtime/discovery-run-handles', // scripts/packed-rpc/discovery-control.mjs
  'adapters/tui/application-ui-controller', // scripts/performance/*, capture scripts
  'adapters/tui/ui-projection', // scripts/capture-run-focus.mjs
  'app/application', // scripts/capture-stream-stall.mjs
  'app/composition', // capture scripts
  'app/storage-journal', // scripts/performance/packed-runtime.mjs
  'app/storage-journal-support', // scripts/performance/packed-runtime.mjs
  'bin/production-startup', // scripts/release/live-evidence-binding.test.mjs
  'domain/canonical', // scripts/package-proof-product-modules.mjs
  'domain/materialized-state-snapshot', // scripts/performance/packed-runtime.mjs
  'domain/provider-values', // scripts/live-required/tangle-sandbox-braid-stress-support.mjs
  'domain/state', // scripts/performance/packed-runtime.mjs
  'eval/release-markers', // scripts/eval/run.mjs
  'eval/runner', // scripts/eval/run.mjs
  'ports/clock', // scripts/performance/packed-runtime.mjs
  'ports/execution', // scripts/capture-stream-stall.mjs
  'ports/ids', // capture scripts
  'views/shared/usage-projection', // scripts/package-proof-product-modules.mjs
  'views/tui/terminal-app', // scripts/performance/*, capture scripts
  'views/tui/theme', // scripts/performance/*, capture scripts
]

// An optional peer that nothing Braid ships depends on is never installed by npm, though pnpm may
// resolve it for development. Such imports stay unresolved, as they are in an unbundled install.
// pnpm also lists the optional platform packages it did not install for this machine.
const shippedManifests = shippedPackages(root, manifest)
  .map(({ path }) => join(path, 'package.json'))
  .filter((path) => existsSync(path))
  .map((path) => JSON.parse(readFileSync(path, 'utf8')))
const depended = new Set(bundleInputs(manifest))
for (const { dependencies, optionalDependencies } of shippedManifests)
  for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) depended.add(name)
const uninstalledPeers = new Set(
  shippedManifests.flatMap((packageJson) =>
    Object.entries(packageJson.peerDependenciesMeta ?? {})
      .filter(([name, meta]) => meta?.optional === true && !depended.has(name))
      .map(([name]) => name),
  ),
)

// Bundled CommonJS calls `require` for Node built-ins; an ES module has none, so each output
// creates one beside the code that uses it.
const REQUIRE_BANNER =
  "import { createRequire as __braidCreateRequire } from 'node:module';\nconst require = __braidCreateRequire(import.meta.url);"

function packageDirectory(name) {
  for (let directory = dirname(fromRoot.resolve(name)); ; directory = dirname(directory)) {
    const path = join(directory, 'package.json')
    if (existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).name === name) return directory
    if (dirname(directory) === directory) throw new Error(`${name} has no package.json`)
  }
}

/** The installed package directory that owns a compiled input, from its last node_modules. */
function owningDirectory(input) {
  const absolute = resolve(root, input)
  const marker = `${sep}node_modules${sep}`
  const at = absolute.lastIndexOf(marker)
  if (at === -1) return undefined
  const [scope, name] = absolute.slice(at + marker.length).split(sep)
  return join(absolute.slice(0, at + marker.length), scope, scope.startsWith('@') ? name : '')
}

// Installed on first use, not with Braid (src/adapters/analysis/managed-analysis-runtime.ts).
const onDemandVersions = { '@dataiku/uv': manifest.devDependencies['@dataiku/uv'] }
for (const [name, version] of Object.entries(onDemandVersions)) {
  if (!/^\d+\.\d+\.\d+$/u.test(version ?? ''))
    throw new Error(`${name} needs an exact devDependencies pin`)
}

const versions = Object.fromEntries(
  bundleInputs(manifest).map((name) => [
    name,
    JSON.parse(readFileSync(join(packageDirectory(name), 'package.json'), 'utf8')).version,
  ]),
)

// Agent Eval names its checker version from the package.json one directory above its module,
// which a bundle does not have; the bundle states the version it compiled instead.
const AGENT_EVAL_VERSION_READ = 'readFileSync(resolve(here, "..", "package.json"), "utf-8")'
const agentEvalVersion = {
  name: 'agent-eval-package-version',
  setup(builder) {
    builder.onLoad(
      // esbuild filters are Go regular expressions, which take no flags.
      { filter: /[\\/]@tangle-network[\\/]agent-eval[\\/]dist[\\/]package-version-[^\\/]+\.js$/ },
      async ({ path }) => {
        const source = await readFile(path, 'utf8')
        if (!source.includes(AGENT_EVAL_VERSION_READ))
          throw new Error(`${path} no longer reads its version as the bundle expects`)
        const version = JSON.stringify({ version: versions['@tangle-network/agent-eval'] })
        return {
          contents: source.replace(AGENT_EVAL_VERSION_READ, JSON.stringify(version)),
          loader: 'js',
        }
      },
    )
  },
}

// Runtime starts its durable writer from durable-writer-thread.js beside the module that owns it.
// As its own entry it shares that module, so both land in chunks/.
const writerThread = join(
  dirname(fromRoot.resolve('@tangle-network/agent-runtime/durable')),
  'durable-writer-thread.js',
)

const result = await build({
  absWorkingDir: root,
  entryPoints: {
    ...Object.fromEntries(
      [...PACKAGE_ENTRIES, ...SCRIPT_ENTRIES].map((entry) => [entry, `src/${entry}.ts`]),
    ),
    'chunks/durable-writer-thread': writerThread,
  },
  outdir: 'dist',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22.19',
  conditions: ['node', 'import'],
  entryNames: '[dir]/[name]',
  chunkNames: 'chunks/[name]-[hash]',
  banner: { js: REQUIRE_BANNER },
  define: {
    __BRAID_BUNDLED_PACKAGE_VERSIONS__: JSON.stringify(versions),
    __BRAID_ON_DEMAND_PACKAGE_VERSIONS__: JSON.stringify(onDemandVersions),
  },
  external: [...Object.keys(manifest.dependencies), ...uninstalledPeers],
  plugins: [agentEvalVersion],
  keepNames: true,
  legalComments: 'eof',
  minifySyntax: true,
  minifyWhitespace: true,
  treeShaking: true,
  sourcemap: false,
  metafile: true,
  logLevel: 'warning',
})

const outputs = Object.entries(result.metafile.outputs)
const outputOf = (pattern) => {
  const found = outputs.filter(([, output]) =>
    Object.keys(output.inputs).some((input) => pattern.test(input.split(sep).join('/'))),
  )
  return found.map(([path]) => join(root, path))
}

// The writer's owner and the writer thread must share a directory.
const writerOwners = outputs
  .filter(([, output]) =>
    Object.keys(output.inputs).some(
      (input) =>
        /@tangle-network\/agent-runtime\/dist\/durable-file-[^/]+\.js$/u.test(
          input.split(sep).join('/'),
        ) && readFileSync(resolve(root, input), 'utf8').includes('./durable-writer-thread.js'),
    ),
  )
  .map(([path]) => dirname(join(root, path)))
for (const directory of writerOwners) {
  if (!existsSync(join(directory, 'durable-writer-thread.js')))
    throw new Error(`Runtime's durable writer thread is not beside its owner in ${directory}`)
}

// Pi TUI loads its clipboard and modifier-key helpers from native/ one directory above its module.
const tuiDirectory = packageDirectory('@earendil-works/pi-tui')
for (const output of outputOf(/@earendil-works\/pi-tui\/dist\/native-module-path\.js$/u)) {
  for (const platform of ['darwin', 'linux']) {
    const prebuilds = join(tuiDirectory, 'native', platform, 'prebuilds')
    for (const target of readdirSync(prebuilds)) {
      for (const file of readdirSync(join(prebuilds, target))) {
        if (!file.endsWith('.node')) continue
        const destination = join(dirname(output), '..', 'native', platform, 'prebuilds', target)
        await mkdir(destination, { recursive: true })
        await copyFile(join(prebuilds, target, file), join(destination, file))
      }
    }
  }
}

// A banner `require` beside a module's own top-level `require` is a syntax error only at load.
for (const [path] of outputs) {
  if (!path.endsWith('.js')) continue
  await transform(await readFile(join(root, path), 'utf8'), { format: 'esm', loader: 'js' })
}

// Every compiled third-party package ships its license text, and the committed inventory names it.
const inventory = new Set(
  JSON.parse(readFileSync(join(root, 'THIRD_PARTY_LICENSES.json'), 'utf8')).packages.map(
    ({ name, version }) => `${name}@${version}`,
  ),
)
const directories = new Set()
for (const [, output] of outputs) {
  for (const input of Object.keys(output.inputs)) {
    const directory = owningDirectory(input)
    if (directory !== undefined) directories.add(directory)
  }
}
const compiled = new Map()
for (const directory of directories) {
  const packageJson = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  compiled.set(`${packageJson.name}@${packageJson.version}`, { directory, packageJson })
}
const absent = [...compiled.keys()].filter((id) => !inventory.has(id))
if (absent.length > 0)
  throw new Error(`Compiled in but absent from THIRD_PARTY_LICENSES.json:\n${absent.join('\n')}`)
const notices = [...compiled]
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([id, { directory, packageJson }]) => {
    const license = packageJson.license?.type ?? packageJson.license ?? 'unstated'
    const file = readdirSync(directory).find((name) =>
      /^(licen[cs]e|copying)(\.(md|txt))?$/iu.test(name),
    )
    const text =
      file === undefined
        ? `The package declares ${license} and publishes no license file.`
        : readFileSync(join(directory, file), 'utf8').trim()
    return `==== ${id} (${license}) ====\n\n${text}\n`
  })
await writeFile(
  join(dist, 'THIRD_PARTY_LICENSES.txt'),
  `Braid's dist directory compiles in code from these packages.\n\n${notices.join('\n')}`,
)

// Every dist module a script imports by path must exist after the build.
const missing = []
for (const file of readdirSync(join(root, 'scripts'), { recursive: true })) {
  if (!file.endsWith('.mjs')) continue
  const text = readFileSync(join(root, 'scripts', file), 'utf8')
  for (const [, path] of text.matchAll(/['"`/]dist\/((?:[\w-]+\/)*[\w.-]+\.js)['"`]/gu))
    if (!existsSync(join(dist, path))) missing.push(`scripts/${file} imports dist/${path}`)
}
if (missing.length > 0)
  throw new Error(`Add these modules to SCRIPT_ENTRIES:\n${missing.join('\n')}`)

const files = outputs.filter(([path]) => path.endsWith('.js')).length
process.stdout.write(`Bundle: ${files} files; ${notices.length} third-party packages compiled in\n`)

if (!process.argv.includes('--package-only')) {
  const { prepareProofTools } = await import('./build-proof-tools.mjs')
  await prepareProofTools({ force: true })
}
