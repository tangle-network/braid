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
// launcher, and sends one prompt on the keyless OpenCode default through `braid rpc`. It passes
// only when that run completed and its answer holds the marker. No credential is involved.
//
// The same install then runs one turn that has to fail: the same runner on a model id nobody
// serves. A program that supervises Braid reads `braid-state.json` beside the configuration, so
// that file must name the failed run's cause, not only its code. This is the one place the
// runner's refusal, the Bridge, the provider package and Braid's state file meet as shipped.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The same OpenCode the fresh-workspace first-run check installs (scripts/first-run).
const OPENCODE = 'opencode-ai@1.19.6'
const TURN_ATTEMPTS = 2
// A keyless turn answers in about ten seconds. One that has not ended by now is given up, so
// the next attempt starts while the release still waits.
const TURN_DEADLINE_MS = 120_000
const ENDED = ['completed', 'failed', 'cancelled', 'unknown', 'waiting']
// No provider serves this id, so the runner refuses the turn by name.
const ABSENT_MODEL = 'braid-first-turn-absent-model'
const LANE_STATE_FILE = 'braid-state.json'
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

/** One `braid rpc` conversation: a marker prompt, and the run it started read to its end. */
async function turn({ binary, environment, workspace, configPath, keyPath }) {
  const marker = `FIRST_TURN_${randomBytes(4).toString('hex').toUpperCase()}_OK`
  const child = spawn(
    binary,
    ['rpc', '--workspace', workspace, '--config', configPath, '--database-key-file', keyPath],
    { cwd: workspace, env: environment, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (data) => {
    stderr = (stderr + String(data)).slice(-6000)
  })
  const exited = new Promise((resolvePromise) =>
    child.once('exit', (code, signal) => resolvePromise({ code, signal })),
  )
  const frames = []
  const waiters = new Set()
  createInterface({ input: child.stdout }).on('line', (line) => {
    frames.push(JSON.parse(line))
    for (const waiter of waiters) waiter()
  })
  child.stdin.on('error', () => {})
  const send = (command, params, done, operationId) => {
    const requestId = `req-${randomUUID()}`
    child.stdin.write(
      `${JSON.stringify({ version: 1, requestId, command, ...(operationId ? { operationId } : {}), params })}\n`,
    )
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check)
        reject(new Error(`braid rpc gave no answer to ${command}; stderr: ${stderr}`))
      }, 60_000)
      function check() {
        const frame = frames.find(
          (item) => item.requestId === requestId && (item.type === 'error' || done(item)),
        )
        if (!frame) return
        clearTimeout(timer)
        waiters.delete(check)
        if (frame.type === 'error')
          reject(new Error(`braid rpc ${command}: ${frame.code}: ${frame.message}`))
        else resolvePromise(frame)
      }
      waiters.add(check)
      check()
    })
  }
  const isState = (frame) => frame.type === 'state'
  const isAck = (frame) => frame.type === 'ack'
  try {
    const startedAt = Date.now()
    await send('initialize', { workspace, subscribe: false }, isState)
    const ready = await send('get_state', { projection: 'full' }, isState)
    const capability = ready.view.capabilities['run.send']
    assert.ok(capability?.available, `run.send is unavailable: ${JSON.stringify(capability)}`)
    const sent = await send(
      'send',
      {
        conversationId: ready.state.conversationId,
        branchId: ready.state.branchId,
        text: `Reply with exactly ${marker} and nothing else.`,
      },
      isAck,
      `op-${randomUUID()}`,
    )
    const runId = sent.runId
    assert.ok(runId, 'the send was acknowledged without a run id')
    let state
    let found
    const deadline = Date.now() + TURN_DEADLINE_MS
    while (Date.now() < deadline) {
      state = await send('get_state', { projection: 'full' }, isState)
      found = state.state.runs.find((item) => item.id === runId)
      if (found && ENDED.includes(found.status)) break
      await new Promise((done) => setTimeout(done, 500))
    }
    // A run that is still going is left behind with its process: asking this session to shut
    // down would wait on that run. The caller's next attempt uses a project of its own.
    assert.ok(
      found && ENDED.includes(found.status),
      `the run was still ${found?.status ?? 'unlisted'} after ${TURN_DEADLINE_MS / 1000} s; stderr: ${stderr}`,
    )
    const answer = state.state.messages
      .filter((message) => message.runId === runId && message.role === 'assistant')
      .map((message) => message.text)
      .join('\n')
    // What a supervising program reads about this run, once Braid has written how it ended. A
    // failed run's cause can land a moment after its status, so a failure waits for it.
    const statePath = join(dirname(configPath), LANE_STATE_FILE)
    let laneState
    const stateDeadline = Date.now() + 15_000
    while (Date.now() < stateDeadline) {
      laneState = existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8')) : undefined
      const reported = laneState?.run?.id === runId ? laneState.run : undefined
      const settled =
        reported?.status === 'failed'
          ? typeof reported.reason === 'string'
          : reported !== undefined && reported.status !== 'running'
      if (settled) break
      await new Promise((done) => setTimeout(done, 250))
    }
    await send('shutdown', { mode: 'wait' }, isAck, `op-${randomUUID()}`)
    child.stdin.end()
    assert.deepEqual(await exited, { code: 0, signal: null }, 'braid rpc did not exit cleanly')
    return {
      runId,
      marker,
      answer,
      status: found?.status,
      error: found?.error,
      outcomeDetail: found?.outcomeDetail,
      laneState,
      stderr,
      turnMs: Date.now() - startedAt,
    }
  } finally {
    child.kill('SIGKILL')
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

// Nothing of the caller's reaches the install: no npm configuration, cache, prefix or script
// allowance, and no other Braid, Bridge or coding program on PATH.
const environment = {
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
  let keyless
  let catalog
  const catalogDeadline = Date.now() + 90_000
  while (keyless === undefined && Date.now() < catalogDeadline) {
    catalog = await (await fetch(`${endpoint}/v1/models`)).json()
    keyless = catalog.data?.find((row) => row.backend === 'opencode' && row.default === true)
    if (keyless === undefined) await new Promise((done) => setTimeout(done, 1_000))
  }
  assert.ok(
    keyless,
    `the Bridge marked no keyless OpenCode default: ${JSON.stringify(catalog).slice(0, 600)}`,
  )
  const route = keyless.id.slice('opencode/'.length)
  const slash = route.indexOf('/')
  const model =
    slash === -1
      ? { provider: 'opencode', default: route }
      : { provider: route.slice(0, slash), default: route.slice(slash + 1) }

  const configDirectory = join(root, 'config')
  await mkdir(configDirectory, { mode: 0o700 })
  const keyPath = join(root, 'database.key')
  await writeFile(keyPath, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 })
  const profilePath = join(configDirectory, 'profile.json')
  await writeFile(
    profilePath,
    JSON.stringify({
      name: 'Braid first turn',
      description: 'One keyless OpenCode turn through the Bridge Braid ships',
      version: '1.0.0',
      harness: 'opencode',
      model,
    }),
    { mode: 0o600 },
  )
  const now = new Date().toISOString()
  const startupConfig = (profile) =>
    JSON.stringify({
      format: 'braid-startup-config',
      schemaVersion: 2,
      profile,
      connectionId: 'connection-first-turn-cli-bridge',
      connections: [
        {
          id: 'connection-first-turn-cli-bridge',
          kind: 'cli-bridge',
          name: 'Bundled local CLI Bridge',
          endpoint,
          providerOptions: { transport: 'local' },
          createdAt: now,
          updatedAt: now,
          lastHealth: { status: 'healthy', checkedAt: now },
        },
      ],
    })

  // A packaging break fails every attempt the same way; the keyless model is a free public
  // service, so one refused, slow or unanswered turn gets a second attempt, and the record says
  // so. Each attempt has a project and a configuration of its own: a run the first attempt left
  // going holds its own conversation, and Braid refuses a second send into that one.
  const failures = []
  let result
  for (let attempt = 1; attempt <= TURN_ATTEMPTS && result === undefined; attempt++) {
    try {
      const attemptDirectory = join(root, `config-first-turn-${attempt}`)
      const workspace = join(root, `project-first-turn-${attempt}`)
      for (const directory of [attemptDirectory, workspace]) await mkdir(directory, { mode: 0o700 })
      const configPath = join(attemptDirectory, 'config.json')
      await writeFile(configPath, startupConfig(profilePath), { mode: 0o600 })
      const done = await turn({ binary, environment, workspace, configPath, keyPath })
      assert.equal(
        done.status,
        'completed',
        `the run ended ${done.status}: ${JSON.stringify(done.error ?? null)}; stderr: ${done.stderr}`,
      )
      assert.ok(
        done.answer.includes(done.marker),
        `the answer lacks the marker: ${done.answer.slice(0, 300)}`,
      )
      result = { runId: done.runId, status: done.status, markerEchoed: true, turnMs: done.turnMs }
    } catch (error) {
      failures.push(String(error?.message ?? error).slice(0, 2000))
      process.stderr.write(`first turn attempt ${attempt} failed: ${failures.at(-1)}\n`)
    }
  }
  assert.ok(result, `no first turn completed in ${TURN_ATTEMPTS} attempts:\n${failures.join('\n')}`)

  // The turn that has to fail. Each attempt gets a project and a configuration of its own, so
  // its conversation and its state file are its own. The cause has to name the refused model.
  const refusals = []
  let failedTurn
  for (let attempt = 1; attempt <= TURN_ATTEMPTS && failedTurn === undefined; attempt++) {
    try {
      const absentDirectory = join(root, `config-absent-model-${attempt}`)
      const absentWorkspace = join(root, `project-absent-model-${attempt}`)
      for (const directory of [absentDirectory, absentWorkspace])
        await mkdir(directory, { mode: 0o700 })
      const absentProfilePath = join(absentDirectory, 'profile.json')
      await writeFile(
        absentProfilePath,
        JSON.stringify({
          name: 'Braid failed turn',
          description: 'One OpenCode turn on a model id that nobody serves',
          version: '1.0.0',
          harness: 'opencode',
          model: { ...model, default: ABSENT_MODEL },
        }),
        { mode: 0o600 },
      )
      const absentConfigPath = join(absentDirectory, 'config.json')
      await writeFile(absentConfigPath, startupConfig(absentProfilePath), { mode: 0o600 })
      const done = await turn({
        binary,
        environment,
        workspace: absentWorkspace,
        configPath: absentConfigPath,
        keyPath,
      })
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
    route: keyless.id,
    attempts: failures.length + 1,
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
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}

const line = `${JSON.stringify({ ...record, completedAt: new Date().toISOString() })}\n`
if (outputPath) {
  await mkdir(dirname(resolve(outputPath)), { recursive: true })
  await writeFile(resolve(outputPath), line, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
}
process.stdout.write(`FIRST_TURN ${line}`)
