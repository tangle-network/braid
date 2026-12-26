#!/usr/bin/env node
// A stranger's first turn on the package a release ships:
//
//   node scripts/release/first-turn.mjs --tarball <braid .tgz> [--output <file>]
//   node scripts/release/first-turn.mjs --registry @tangle-network/braid@<version> [--output <file>]
//
// `braid --version` passes on a package whose first turn cannot run: the version path loads
// neither the native storage calls nor the Bridge. So this installs the package the way a new
// user does, with a fresh HOME, npm prefix and cache and npm's own default install-script policy
// (npm 11 runs no dependency's install script unless the user allows it), installs OpenCode as
// that user's one coding program, starts the Bridge that ships inside Braid with Braid's own
// launcher, and sends one prompt to a loopback OpenCode provider through `braid rpc`. The
// streamed answer and the provider's own receipt must agree on the fresh marker.
//
// The same install then runs one turn that has to fail: the same runner on a model id nobody
// serves. A program that supervises Braid reads `braid-state.json` beside the configuration, so
// that file must name the failed run's cause, not only its code. This is the one place the
// runner's refusal, the Bridge, the provider package and Braid's state file meet as shipped.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { firstTurn, TURN_ATTEMPTS, turn, writeProject } from './first-turn-attempts.mjs'
import { SCRIPTED_ROUTE, scriptedOpenCode } from './scripted-opencode.mjs'

// The same OpenCode the fresh-workspace first-run check installs (scripts/first-run).
const OPENCODE = 'opencode-ai@1.19.6'
// No provider serves this id, so the runner refuses the turn by name.
const ABSENT_MODEL = 'braid-first-turn-absent-model'
const retryRegistryCommand = fileURLToPath(new URL('./retry-registry-command.sh', import.meta.url))

function option(name) {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`)
  return value
}

function run(file, args, { env, cwd, timeoutMs = 120_000, label = file } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const take = (chunk) => {
      output = (output + String(chunk)).slice(-2 * 1024 * 1024)
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise(output)
      else
        reject(
          new Error(
            `${label} ended with code ${code} and signal ${signal}\n${output.slice(-6000)}`,
          ),
        )
    })
  })
}

function onPath(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory && existsSync(join(directory, name))) return join(directory, name)
  }
  throw new Error(`${name} is not on PATH`)
}

async function freePort() {
  return await new Promise((resolvePromise) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePromise(port))
    })
  })
}

/** Every process this check started names the fresh root in its command line. */
function stopProcessesUnder(root) {
  const listed = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  for (const line of (listed.stdout ?? '').split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line)
    if (!match || Number(match[1]) === process.pid || !match[2].includes(root)) continue
    try {
      process.kill(Number(match[1]), 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
}

const tarball = option('--tarball')
const registry = option('--registry')
const outputPath = option('--output')
assert.ok(
  (tarball === undefined) !== (registry === undefined),
  'pass exactly one of --tarball <file> or --registry <package@version>',
)
const spec = tarball === undefined ? registry : resolve(tarball)
const npm = onPath('npm')
const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-first-turn-')))
const home = join(root, 'home')
const prefix = join(root, 'prefix')
const runnerPrefix = join(root, 'runner')
for (const directory of [home, prefix, runnerPrefix]) await mkdir(directory, { mode: 0o700 })

// The machine's network trust and proxy settings stay, because a user on this machine has them:
// a Tangle Sandbox's egress presents certificates from tangle-egress-ca, trusted only through
// NODE_EXTRA_CA_CERTS and SSL_CERT_FILE; without them npm fails with SELF_SIGNED_CERT_IN_CHAIN.
const NETWORK_SETTINGS = [
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
]
const networkSettings = Object.fromEntries(
  NETWORK_SETTINGS.filter((name) => process.env[name] !== undefined).map((name) => [
    name,
    process.env[name],
  ]),
)

// Nothing else of the caller's reaches the install: no npm configuration, cache, prefix or script
// allowance, and no other Braid, Bridge or coding program on PATH.
const environment = {
  ...networkSettings,
  HOME: home,
  PATH: [
    join(prefix, 'bin'),
    join(runnerPrefix, 'bin'),
    dirname(process.execPath),
    dirname(npm),
    '/usr/bin',
    '/bin',
  ].join(delimiter),
  LANG: 'C.UTF-8',
  NO_COLOR: '1',
  NODE_NO_WARNINGS: '1',
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_STATE_HOME: join(home, '.local', 'state'),
  XDG_CACHE_HOME: join(home, '.cache'),
  npm_config_prefix: prefix,
  npm_config_cache: join(home, '.npm'),
  npm_config_userconfig: join(home, '.npmrc'),
  npm_config_update_notifier: 'false',
  ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
}

let record
let bridgeLog
let provider
try {
  const npmVersion = (await run(npm, ['--version'], { env: environment, cwd: home })).trim()
  assert.ok(
    Number(npmVersion.split('.')[0]) >= 11,
    `this check needs npm 11 or newer, whose default install-script policy is the one a new user gets; found npm ${npmVersion}`,
  )
  const install = ['install', '--global', '--no-audit', '--no-fund', spec]
  const installed = await run(
    registry === undefined ? npm : 'bash',
    registry === undefined ? install : [retryRegistryCommand, npm, ...install],
    { env: environment, cwd: home, timeoutMs: 20 * 60_000, label: `npm install --global ${spec}` },
  )
  // npm names each dependency whose install script it did not run.
  const skippedInstallScripts = installed
    .split('\n')
    .map((line) => /install-scripts\s+(\S+@[^\s(]+)/u.exec(line)?.[1])
    .filter(Boolean)
  const packageRoot = join(prefix, 'lib', 'node_modules', '@tangle-network', 'braid')
  const binary = join(prefix, 'bin', 'braid')
  const packageJson = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  const version = (await run(binary, ['--version'], { env: environment, cwd: home })).trim()
  assert.equal(version, packageJson.version, 'braid --version differs from the installed package')
  if (registry !== undefined && /@\d+\.\d+\.\d+/u.test(registry))
    assert.ok(registry.endsWith(`@${version}`), `installed ${version}, asked for ${registry}`)

  // The user's own coding program, with its own install script allowed: its packaging, not
  // Braid's. An npm that refuses the allowance flag installs it under its default policy.
  const runner = ['install', '--global', '--no-audit', '--no-fund', '--prefix', runnerPrefix]
  await run(npm, [...runner, '--allow-scripts=opencode-ai', OPENCODE], {
    env: environment,
    cwd: home,
    timeoutMs: 10 * 60_000,
  }).catch(() =>
    run(npm, [...runner, OPENCODE], { env: environment, cwd: home, timeoutMs: 10 * 60_000 }),
  )

  provider = await scriptedOpenCode()
  await provider.configure(environment)

  // Braid's own launcher, the one setup uses, starts the Bridge that came as its dependency.
  const endpoint = `http://127.0.0.1:${await freePort()}`
  const dataDirectory = join(environment.XDG_DATA_HOME, 'braid')
  bridgeLog = join(dataDirectory, 'cli-bridge', 'cli-bridge.log')
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 })
  const launcher = await import(
    pathToFileURL(join(packageRoot, 'dist/adapters/connections/local-cli-bridge-launcher.js')).href
  )
  const started = await launcher.startLocalCliBridge(endpoint, { dataDirectory, environment })
  assert.equal(started.status, 'started', `the Bridge did not start: ${JSON.stringify(started)}`)
  let scripted
  let catalog
  const catalogDeadline = Date.now() + 90_000
  while (scripted === undefined && Date.now() < catalogDeadline) {
    catalog = await (await fetch(`${endpoint}/v1/models`)).json()
    scripted = catalog.data?.find((row) => row.backend === 'opencode' && row.default === true)
    if (scripted === undefined) await new Promise((done) => setTimeout(done, 1_000))
  }
  assert.ok(
    scripted,
    `the Bridge marked no scripted OpenCode default: ${JSON.stringify(catalog).slice(0, 600)}`,
  )
  assert.equal(scripted.id, SCRIPTED_ROUTE, 'refusing an unrecognized first-turn provider')
  const route = scripted.id.slice('opencode/'.length)
  const slash = route.indexOf('/')
  const model =
    slash === -1
      ? { provider: 'opencode', default: route }
      : { provider: route.slice(0, slash), default: route.slice(slash + 1) }

  const keyPath = join(root, 'database.key')
  await writeFile(keyPath, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 })
  const { result, failures } = await firstTurn({
    root,
    braid: [binary],
    verifyMarker(marker, streamedAnswer) {
      provider.verifyMarker(marker)
      assert.ok(
        streamedAnswer.includes(marker),
        `the RPC text deltas lost the first-turn marker: ${JSON.stringify(streamedAnswer)}`,
      )
    },
    environment,
    keyPath,
    endpoint,
    profile: {
      name: 'Braid first turn',
      description: 'One scripted OpenCode turn through the Bridge Braid ships',
      version: '1.0.0',
      harness: 'opencode',
      model,
    },
  })
  assert.ok(result, `no first turn completed in ${TURN_ATTEMPTS} attempts:\n${failures.join('\n')}`)

  // The turn that has to fail. Each attempt gets a project and a configuration of its own, so
  // its conversation and its state file are its own. The cause has to name the refused model.
  const refusals = []
  let failedTurn
  for (let attempt = 1; attempt <= TURN_ATTEMPTS && failedTurn === undefined; attempt++) {
    try {
      const absent = await writeProject({
        root,
        name: `absent-model-${attempt}`,
        endpoint,
        profile: {
          name: 'Braid failed turn',
          description: 'One OpenCode turn on a model id that nobody serves',
          version: '1.0.0',
          harness: 'opencode',
          model: { ...model, default: ABSENT_MODEL },
        },
      })
      const done = await turn({ braid: [binary], environment, keyPath, ...absent })
      const seen = `run ${done.status}, error ${JSON.stringify(done.error ?? null)}, transcript cause ${JSON.stringify(done.outcomeDetail ?? null)}, state file ${JSON.stringify(done.laneState ?? null)}`
      assert.equal(done.status, 'failed', `a turn on a model nobody serves did not fail: ${seen}`)
      const reported = done.laneState?.run
      assert.equal(
        reported?.id,
        done.runId,
        `the state file does not report the failed run: ${seen}`,
      )
      assert.equal(reported.status, 'failed', `the state file does not say the run failed: ${seen}`)
      assert.ok(
        typeof reported.reason === 'string' && reported.reason.includes(ABSENT_MODEL),
        `the state file names no cause for the failed run, or one that leaves out the refused model: ${seen}`,
      )
      failedTurn = {
        runId: done.runId,
        status: done.status,
        error: reported.error,
        reason: reported.reason,
        turnMs: done.turnMs,
      }
    } catch (error) {
      refusals.push(String(error?.message ?? error).slice(0, 2000))
      process.stderr.write(`failed turn attempt ${attempt}: ${refusals.at(-1)}\n`)
    }
  }
  assert.ok(
    failedTurn,
    `no failed turn named its cause in ${TURN_ATTEMPTS} attempts:\n${refusals.join('\n')}`,
  )
  if (process.argv.includes('--packed-rpc')) {
    const { runPackedFirstRun } = await import('../packed-rpc/first-run-tui.mjs')
    await runPackedFirstRun({ binary, home, environment, endpoint, provider })
    process.stdout.write(
      'Packed setup, immediate send, restart, and persisted scripted turn passed\n',
    )
  }
  record = {
    proof: 'braid-first-turn',
    source: registry === undefined ? 'tarball' : 'registry',
    package: `${packageJson.name}@${version}`,
    platform: process.platform,
    architecture: process.arch,
    node: process.version,
    npm: npmVersion,
    skippedInstallScripts,
    runner: OPENCODE,
    route: scripted.id,
    attempts: failures.length + 1,
    failedAttempts: failures,
    ...result,
    failedTurn: { attempts: refusals.length + 1, ...failedTurn },
  }
} catch (error) {
  if (bridgeLog && existsSync(bridgeLog))
    process.stderr.write(`Bridge log tail:\n${(await readFile(bridgeLog, 'utf8')).slice(-3000)}\n`)
  throw error
} finally {
  // Braid never stops the Bridge it starts; this check does.
  stopProcessesUnder(root)
  await provider?.close()
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}

const line = `${JSON.stringify({ ...record, completedAt: new Date().toISOString() })}\n`
if (outputPath) {
  await mkdir(dirname(resolve(outputPath)), { recursive: true })
  await writeFile(resolve(outputPath), line, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
}
process.stdout.write(`FIRST_TURN ${line}`)
