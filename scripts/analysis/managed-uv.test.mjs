// A published Braid installs uv on its first analysis instead of with Braid or when it opens. The
// built bundle's installer runs here against the registry, twice at once in an empty cache, and
// the uv it installed starts.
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
    // Opening Braid only names where uv will be; it installs nothing.
    const opened = await runtime.ensureManagedAnalysisRunner({ install: false, environment })
    assert.equal(opened.uvPending, true)
    const [first, second] = await Promise.all([
      runtime.ensureManagedAnalysisRunner({ install: true, environment }),
      runtime.ensureManagedAnalysisRunner({ install: true, environment }),
    ])
    assert.ok(first.runner, 'no managed runner on this platform')
    assert.equal(first.uvPending, false)
    assert.deepEqual(second.runner.launcherProbeArgs, first.runner.launcherProbeArgs)
    assert.deepEqual(opened.runner.launcherProbeArgs, first.runner.launcherProbeArgs)
    assert.ok(first.runner.launcherProbeArgs[0].startsWith(join(cache, 'braid', `uv-${version}`)))
    const { stdout } = await run(first.runner.command, first.runner.launcherProbeArgs)
    assert.match(stdout, /^uv \d+\.\d+\.\d+/u)
  } finally {
    await rm(cache, { recursive: true, force: true })
  }
})
