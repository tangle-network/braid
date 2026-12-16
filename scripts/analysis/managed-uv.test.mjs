// A published Braid installs uv on its first analysis instead of with Braid. The built bundle's
// installer runs here against the registry, twice at once in an empty cache, and the uv it
// installed starts.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { nativeInstallEnvironment } from '../native-install-environment.mjs'

const run = promisify(execFile)
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

test('a first analysis installs the pinned uv once and starts it', {
  timeout: 300_000,
}, async () => {
  const manifest = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8'))
  const version = manifest.devDependencies['@dataiku/uv']
  const runtime = await import(
    pathToFileURL(join(repository, 'dist/adapters/analysis/managed-analysis-runtime.js')).href
  )
  const cache = await mkdtemp(join(tmpdir(), 'braid-managed-uv-'))
  try {
    const environment = { ...nativeInstallEnvironment(), XDG_CACHE_HOME: cache }
    const [first, second] = await Promise.all([
      runtime.ensureManagedAnalysisRunner({}, environment),
      runtime.ensureManagedAnalysisRunner({}, environment),
    ])
    assert.ok(first, 'no managed runner on this platform')
    assert.deepEqual(second.launcherProbeArgs, first.launcherProbeArgs)
    assert.ok(first.launcherProbeArgs[0].startsWith(join(cache, 'braid', `uv-${version}`)))
    const { stdout } = await run(first.command, first.launcherProbeArgs)
    assert.match(stdout, /^uv \d+\.\d+\.\d+/u)
  } finally {
    await rm(cache, { recursive: true, force: true })
  }
})
