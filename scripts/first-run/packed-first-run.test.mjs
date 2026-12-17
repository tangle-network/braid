// First run as a stranger gets it: the packed Braid tarball installed with one npm command into a
// fresh directory, a fresh HOME, an empty project, no `cli-bridge` on PATH, and `braid` with no
// arguments in a real terminal. The CLI Bridge arrives as Braid's own dependency; nothing on this
// path is a stand-in.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'
import { nativeInstallEnvironment } from '../native-install-environment.mjs'
import { npmInvocation, pnpmInvocation } from '../release/platform.mjs'
import { stagePackageSource } from '../release/stage-package-source.mjs'

const run = promisify(execFile)
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const COLUMNS = 100
const ROWS = 32
/**
 * A harness's first turn on a clean machine can install its own dependencies before answering
 * (OpenCode 1.19.6 took 128 s in a fresh Tangle Sandbox on 2026-12-14), so the wait is long.
 */
const VALIDATION_TURN_TIMEOUT_MS = 240_000
/**
 * The Bridge Braid 0.3.28 and 0.3.29 install. It has no `GET /v1/seats`, and one an earlier Braid
 * started can still hold the port when a newer Braid runs.
 */
const BRIDGE_WITHOUT_SEATS_ROUTE =
  'https://github.com/drewstone/cli-bridge/releases/download/braid-0.4.6/tangle-network-cli-bridge-0.4.6.tgz'
/** Each agent that cannot run yet, named with its state, as setup words it from the seat rows. */
const AGENT_NOTICE =
  /(Claude Code|Codex|OpenCode|Pi): (not installed|signed out|sign-in state unknown)/u

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}

/** Pack this checkout and install it the way a user would; its dependencies bring the Bridge. */
async function installPacked(root) {
  const packDirectory = join(root, 'pack')
  const installDirectory = join(root, 'install')
  await mkdir(packDirectory)
  await mkdir(installDirectory)
  const source = join(root, 'source')
  await mkdir(source)
  await stagePackageSource(repository, source)
  // Keep the declarations from the build. Prepack regenerates the JavaScript in this copy.
  await cp(join(repository, 'dist'), join(source, 'dist'), { recursive: true })
  const pnpm = pnpmInvocation(['pack', '--pack-destination', packDirectory])
  await run(pnpm.file, pnpm.args, { cwd: source, maxBuffer: 16 * 1024 * 1024 })
  const tarball = (await readdir(packDirectory)).find((name) => name.endsWith('.tgz'))
  assert.ok(tarball, 'pnpm pack produced no tarball')
  await writeFile(
    join(installDirectory, 'package.json'),
    `${JSON.stringify({ name: 'braid-first-run', private: true })}\n`,
  )
  const npm = npmInvocation([
    'install',
    '--no-audit',
    '--no-fund',
    '--package-lock=false',
    join(packDirectory, tarball),
  ])
  await run(npm.file, npm.args, {
    cwd: installDirectory,
    env: nativeInstallEnvironment(),
    maxBuffer: 64 * 1024 * 1024,
  })
  const braid = join(installDirectory, 'node_modules', '@tangle-network', 'braid')
  return join(braid, 'dist', 'bin', 'braid.js')
}

/** Processes this check started, found by the fresh root in their command line. */
async function processesUnder(root) {
  const pids = []
  for (const entry of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/u.test(entry) || Number(entry) === process.pid) continue
    const command = await readFile(join('/proc', entry, 'cmdline'), 'utf8').catch(() => '')
    if (command.includes(root)) pids.push(Number(entry))
  }
  return pids
}

/**
 * Every Node process of one stranger's run loads this first (through NODE_OPTIONS, which Braid
 * passes to what it starts), and one started as `cli-bridge --seats` writes a line, so the check
 * sees whether Braid ran that second Bridge process. It changes nothing a process does.
 */
async function seatsCommandWitness(directory) {
  const log = join(directory, 'seats-commands.log')
  const hook = join(directory, 'seats-witness.mjs')
  await writeFile(
    hook,
    [
      "import { appendFileSync } from 'node:fs'",
      `if (process.argv.includes('--seats')) appendFileSync(${JSON.stringify(log)}, \`\${process.pid}\\n\`)`,
      '',
    ].join('\n'),
  )
  const runs = async () => {
    const text = await readFile(log, 'utf8').catch(() => '')
    return text.split('\n').filter((line) => line !== '').length
  }
  return { environment: { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` }, runs }
}

/** A stranger's shell: a fresh HOME, Node and system tools, and any extra bin directories first. */
function strangerEnvironment(home, port, binDirectories = []) {
  return {
    HOME: home,
    // No npm bin directory unless given, so no cli-bridge on PATH.
    PATH: [...binDirectories, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    // A free loopback port instead of 3344, so a Bridge another check runs is never reused.
    BRAID_CLI_BRIDGE_ENDPOINT: `http://127.0.0.1:${port}`,
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
  }
}

function startTerminal(binary, workspace, environment, args = []) {
  const emulator = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const child = pty.spawn(process.execPath, [binary, ...args], {
    cwd: workspace,
    env: environment,
    cols: COLUMNS,
    rows: ROWS,
  })
  let exited = false
  child.onExit(() => {
    exited = true
  })
  child.onData((chunk) => emulator.write(chunk))
  const screen = () =>
    Array.from(
      { length: ROWS },
      (_, row) =>
        emulator.buffer.active
          .getLine(emulator.buffer.active.viewportY + row)
          ?.translateToString(true) ?? '',
    ).join('\n')
  const waitFor = async (predicate, label, timeoutMs = 90_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      assert.ok(!exited, `braid exited before ${label}\n${screen()}`)
      assert.ok(Date.now() < deadline, `timed out waiting for ${label}\n${screen()}`)
      await new Promise((done) => setTimeout(done, 50))
    }
  }
  return {
    screen,
    waitFor,
    write: (data) => child.write(data),
    close: () => {
      if (!exited) child.kill()
      emulator.dispose()
    },
  }
}

test('a fresh install starts the CLI Bridge it ships with and reaches setup', {
  timeout: 15 * 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-first-run-'))
  let terminal
  try {
    const binary = await installPacked(root)
    const home = join(root, 'home')
    const workspace = join(root, 'project')
    await mkdir(home)
    await mkdir(workspace)
    const port = await freePort()
    const seatsCommand = await seatsCommandWitness(await mkdtemp(join(root, 'witness-')))
    const environment = { ...strangerEnvironment(home, port), ...seatsCommand.environment }
    const started = performance.now()
    terminal = startTerminal(binary, workspace, environment)
    const setupScreens = [
      'review and start',
      'choose an AgentProfile',
      'Connect a coding agent',
      'CLI Bridge must be installed',
    ]
    await terminal.waitFor(
      () =>
        !terminal.screen().includes('ctrl+c quit') &&
        setupScreens.some((text) => terminal.screen().includes(text)),
      'the setup screen',
    )
    const screen = terminal.screen()
    const setupSeconds = (performance.now() - started) / 1_000
    assert.doesNotMatch(
      screen,
      /CLI Bridge must be installed/u,
      `setup did not find the installed CLI Bridge\n${screen}`,
    )
    // The Bridge that answers is the real package, started by Braid into its data directory.
    const identity = await (await fetch(`http://127.0.0.1:${port}/`)).json()
    assert.equal(identity.name, 'cli-bridge')
    const log = await readFile(
      join(environment.XDG_DATA_HOME, 'braid', 'cli-bridge', 'cli-bridge.log'),
      'utf8',
    )
    assert.match(log, /\[cli-bridge\] listening on http:\/\/127\.0\.0\.1:/u)
    // Setup asks the Bridge it started for each agent's sign-in state (`GET /v1/seats`). A second
    // Bridge process, `cli-bridge --seats`, would load the server again and redo OpenCode's reads.
    assert.equal(
      await seatsCommand.runs(),
      0,
      'Braid ran `cli-bridge --seats` beside the Bridge it started',
    )
    const seatsRoute = await fetch(`http://127.0.0.1:${port}/v1/seats`)
    assert.equal(seatsRoute.status, 200, 'the packaged Bridge does not answer GET /v1/seats')
    assert.ok(Array.isArray(await seatsRoute.json()), 'GET /v1/seats answered no seat rows')
    if (screen.includes('Connect a coding agent')) {
      // Nothing is signed in here: setup names each agent's state and fix, never "start a bridge".
      assert.doesNotMatch(screen, /Start CLI Bridge/u, `stale bridge advice\n${screen}`)
      assert.match(screen, /Sign in to one agent/u, `no agent list\n${screen}`)
      assert.match(screen, AGENT_NOTICE, `no agent named with its state\n${screen}`)
      assert.match(screen, /braid --profile coding-agent/u, `no cloud route named\n${screen}`)
    }
    const reached = setupScreens.find((text) => screen.includes(text))
    process.stdout.write(`FIRST_RUN ${JSON.stringify({ setupSeconds, reached })}\n`)
    terminal.close()

    // The command that screen names: the bundled profile resolves from the installed package and
    // setup offers a Tangle Sandbox for it, with no profile file in the project.
    terminal = startTerminal(binary, workspace, environment, ['--profile', 'coding-agent'])
    await terminal.waitFor(
      () => terminal.screen().includes('choose an AgentProfile'),
      'setup with the bundled profile',
    )
    const profileStep = terminal.screen()
    assert.match(profileStep, /coding-agent/u, `bundled profile not listed\n${profileStep}`)
    terminal.write('\r')
    await terminal.waitFor(
      () => terminal.screen().includes('Tangle Sandbox'),
      'the connection choices for the bundled profile',
    )
    terminal.close()

    // A stranger whose one coding CLI is OpenCode with no account: the Bridge marks a keyless model
    // as OpenCode's default, and setup opens on review with that route chosen, so Enter is the one
    // confirm. OpenCode's own provider is named `opencode`, the same as its runner.
    const runnerPrefix = join(root, 'runner')
    const opencode = npmInvocation([
      'install',
      '--global',
      '--no-audit',
      '--no-fund',
      '--prefix',
      runnerPrefix,
      'opencode-ai@1.19.6',
    ])
    await run(opencode.file, opencode.args, {
      env: nativeInstallEnvironment(),
      maxBuffer: 64 * 1024 * 1024,
    })
    const keylessHome = join(root, 'home-keyless')
    const keylessWorkspace = join(root, 'project-keyless')
    await mkdir(keylessHome)
    await mkdir(keylessWorkspace)
    const keylessPort = await freePort()
    const keylessSeatsCommand = await seatsCommandWitness(await mkdtemp(join(root, 'witness-')))
    const keylessStarted = performance.now()
    terminal = startTerminal(binary, keylessWorkspace, {
      ...strangerEnvironment(keylessHome, keylessPort, [join(runnerPrefix, 'bin')]),
      ...keylessSeatsCommand.environment,
    })
    const keylessSetup = /review and start|choose an AgentProfile|Connect a coding agent/u
    await terminal.waitFor(
      () => !terminal.screen().includes('ctrl+c quit') && keylessSetup.test(terminal.screen()),
      'setup with keyless OpenCode',
      180_000,
    )
    const review = terminal.screen()
    const keylessSeconds = (performance.now() - keylessStarted) / 1_000
    assert.match(review, /review and start/u, `setup did not preselect a ready route\n${review}`)
    // The review names each agent that cannot run yet, from the seats the Bridge answered.
    assert.match(
      review.replace(/\s+/gu, ' '),
      AGENT_NOTICE,
      `the review names no agent that cannot run\n${review}`,
    )
    assert.equal(
      await keylessSeatsCommand.runs(),
      0,
      'Braid ran `cli-bridge --seats` beside the Bridge it started',
    )
    const catalog = await (await fetch(`http://127.0.0.1:${keylessPort}/v1/models`)).json()
    const keylessDefault = catalog.data.find(
      (row) => row.backend === 'opencode' && row.default === true,
    )
    assert.ok(keylessDefault, `the Bridge marked no OpenCode default\n${JSON.stringify(catalog)}`)
    const chosen = keylessDefault.id.slice('opencode/'.length)
    assert.ok(
      review.replace(/\s+/gu, ' ').includes(chosen),
      `setup did not choose the Bridge's keyless default ${chosen}\n${review}`,
    )
    process.stdout.write(`FIRST_RUN_KEYLESS ${JSON.stringify({ keylessSeconds, chosen })}\n`)

    // The same stranger picks the paid route, Tangle Sandbox. Setup moves to the bundled profile,
    // which runs through Tangle Router and bills their account. Carrying the keyless route into the
    // sandbox ran it on the sandbox's shared free quota: "Free usage exceeded" on 2026-12-15.
    const keys = async (...chunks) => {
      for (const chunk of chunks) {
        terminal.write(chunk)
        await new Promise((done) => setTimeout(done, 150))
      }
    }
    const flat = () => terminal.screen().replace(/\s+/gu, ' ')
    await keys('\u001b[B', '\r')
    await terminal.waitFor(() => flat().includes('choose a connection'), 'the connection list')
    await keys('Tangle Sandbox', '\r')
    await terminal.waitFor(() => flat().includes('workspace · cloud sandbox'), 'the workspace form')
    await keys('\r', '\r', '\r')
    await terminal.waitFor(() => flat().includes('credential · Tangle Sandbox'), 'the key prompt')
    // The prompt names the key and where to create one, so this path needs no docs.
    assert.match(flat(), /Tangle API key/u, `the key prompt names no key\n${terminal.screen()}`)
    assert.match(
      flat().replace(/ /gu, ''),
      /https:\/\/sandbox\.tangle\.tools\//u,
      `the key prompt names no place to create one\n${terminal.screen()}`,
    )
    // Setup stores the key without calling Tangle; nothing here reaches the network.
    await keys('not-a-tangle-key', '\r')
    await terminal.waitFor(
      () => flat().includes('review and start') && flat().includes('Tangle Sandbox'),
      'the review of the Sandbox choice',
    )
    const cloudReview = flat()
    assert.match(
      cloudReview,
      /coding-agent · OpenCode · glm-5\.3 · Tangle Sandbox/u,
      `Tangle Sandbox kept a route that bills nothing to the account\n${terminal.screen()}`,
    )
    assert.ok(
      !cloudReview.includes(chosen.split('/').at(-1)),
      `the keyless route went to the sandbox\n${cloudReview}`,
    )
    // Back on this machine, the keyless route returns: the profile follows the connection until
    // the user picks one.
    await keys('\u001b[B', '\u001b[B', '\r')
    await terminal.waitFor(
      () => flat().includes('choose a connection'),
      'the connection list again',
    )
    await keys('Local CLI Bridge', '\r')
    await terminal.waitFor(
      () => flat().includes('review and start') && flat().includes(chosen),
      'the review of the local route',
    )
    // Tangle Inference runs only direct-chat profiles: setup moves to the bundled one rather than
    // carrying a coding runner the first task would refuse (CONNECTION_MODEL_HARNESS_MISMATCH).
    await keys('\u001b[B', '\r')
    await terminal.waitFor(() => flat().includes('choose a connection'), 'the connection list')
    await keys('Tangle Inference', '\r')
    await terminal.waitFor(() => flat().includes('credential · Tangle Inference'), 'its key prompt')
    assert.match(
      flat().replace(/ /gu, ''),
      /TangleRouterAPIkey.*https:\/\/router\.tangle\.tools\//u,
      `the Inference key prompt names no key source\n${terminal.screen()}`,
    )
    await keys('not-a-tangle-key', '\r')
    await terminal.waitFor(
      () => flat().includes('review and start') && flat().includes('Tangle Inference'),
      'the review of the Inference choice',
    )
    assert.match(
      flat(),
      /router-chat · .{0,40}glm-5\.3 · Tangle Inference/u,
      `Tangle Inference kept a profile it cannot run\n${terminal.screen()}`,
    )

    // Another stranger with the same one coding CLI only reads the review, then presses Enter.
    terminal.close()
    const readerHome = join(root, 'home-reader')
    const readerWorkspace = join(root, 'project-reader')
    await mkdir(readerHome)
    await mkdir(readerWorkspace)
    terminal = startTerminal(
      binary,
      readerWorkspace,
      strangerEnvironment(readerHome, await freePort(), [join(runnerPrefix, 'bin')]),
    )
    await terminal.waitFor(
      () => flat().includes('review and start') && flat().includes(chosen),
      'the review of the keyless route for a stranger who only reads it',
      180_000,
    )
    // The review is on screen and nobody has confirmed. Braid validates the preselected agent now,
    // with a real model turn through the Bridge it started, so reading the screen hides that turn.
    // The Bridge records one `chat <runner>` span for each turn it served, answered or refused.
    const spans = join(readerHome, '.local', 'share', 'braid', 'cli-bridge', 'data', 'traces')
    const servedTurns = async () =>
      (await readFile(join(spans, 'spans.jsonl'), 'utf8').catch(() => ''))
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line))
        .filter((span) => typeof span.name === 'string' && span.name.startsWith('chat '))
    const waitForTurns = async (count, label) => {
      const deadline = Date.now() + VALIDATION_TURN_TIMEOUT_MS
      for (;;) {
        const turns = await servedTurns()
        if (turns.length >= count) return turns
        assert.ok(Date.now() < deadline, `timed out waiting for ${label}\n${terminal.screen()}`)
        await new Promise((done) => setTimeout(done, 100))
      }
    }
    const reviewShown = performance.now()
    const beforeConfirm = await waitForTurns(
      1,
      'the validation turn of the preselected agent while its review is on screen',
    )
    const validatedSeconds = (performance.now() - reviewShown) / 1_000
    assert.equal(beforeConfirm.length, 1, 'one validation turn before the confirm')
    assert.match(terminal.screen(), /review and start/u, 'the review stays until the confirm')
    const config = join(readerWorkspace, '.braid', 'config.json')
    await assert.rejects(readFile(config), { code: 'ENOENT' }, 'saved before the confirm')

    // The one confirm uses that finished validation and runs no second turn. What follows is the
    // validation's own outcome. A pass saves the selection and opens the composer. A refusal (the
    // keyless model's shared quota can be spent) shows its reason and saves nothing.
    const confirmed = performance.now()
    terminal.write('\r')
    await terminal.waitFor(
      () => /selection applied|model validation at/u.test(flat()),
      'the outcome of the confirm',
      120_000,
    )
    const confirmSeconds = (performance.now() - confirmed) / 1_000
    const outcome = flat()
    const turnsAtOutcome = await servedTurns()
    assert.equal(turnsAtOutcome.length, 1, `the confirm ran its own validation turn\n${outcome}`)
    const passed = /selection applied/u.test(outcome)
    if (passed) {
      assert.match(outcome, /verified: Bounded model validation succeeded/u, outcome)
      const saved = await readFile(config, 'utf8')
      assert.ok(saved.includes(chosen.split('/').at(-1)), `not the validated agent\n${saved}`)
    } else {
      await assert.rejects(readFile(config), { code: 'ENOENT' }, 'saved without a passing turn')
      // The next confirm follows whatever the person fixed, so it runs a new turn.
      terminal.write('\r')
      await waitForTurns(2, 'a new validation turn for the confirm after a refusal')
    }
    process.stdout.write(
      `FIRST_RUN_CONFIRM ${JSON.stringify({ passed, validatedSeconds, confirmSeconds })}\n`,
    )

    // A Bridge an earlier Braid started outlives it and still holds the port: the real Bridge
    // package that Braid shipped before `GET /v1/seats` existed. It answers that route with 404, so
    // setup reads the seats once with `cli-bridge --seats` from the package installed beside Braid,
    // and the review still names each agent that cannot run.
    terminal.close()
    terminal = undefined
    const olderPrefix = join(root, 'older-bridge')
    await mkdir(olderPrefix)
    const olderInstall = npmInvocation([
      'install',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      '--prefix',
      olderPrefix,
      BRIDGE_WITHOUT_SEATS_ROUTE,
    ])
    await run(olderInstall.file, olderInstall.args, {
      env: nativeInstallEnvironment(),
      maxBuffer: 64 * 1024 * 1024,
    })
    const olderHome = join(root, 'home-older-bridge')
    const olderWorkspace = join(root, 'project-older-bridge')
    await mkdir(olderHome)
    await mkdir(olderWorkspace)
    const olderPort = await freePort()
    const olderSeatsCommand = await seatsCommandWitness(await mkdtemp(join(root, 'witness-')))
    const olderEnvironment = {
      ...strangerEnvironment(olderHome, olderPort, [join(runnerPrefix, 'bin')]),
      ...olderSeatsCommand.environment,
    }
    const olderBin = join(olderPrefix, 'node_modules', '@tangle-network', 'cli-bridge', 'bin')
    const olderBridge = spawn(process.execPath, [join(olderBin, 'cli-bridge.mjs')], {
      cwd: olderHome,
      detached: true,
      stdio: 'ignore',
      env: {
        ...olderEnvironment,
        BRIDGE_HOST: '127.0.0.1',
        BRIDGE_PORT: String(olderPort),
        BRIDGE_BACKENDS: 'claude,codex,opencode,pi',
        BRIDGE_DATA_DIR: join(olderHome, 'bridge-data'),
      },
    })
    olderBridge.unref()
    const olderDeadline = Date.now() + 90_000
    for (;;) {
      const health = await fetch(`http://127.0.0.1:${olderPort}/health`).catch(() => undefined)
      await health?.body?.cancel()
      if (health !== undefined) break
      assert.ok(Date.now() < olderDeadline, 'the older Bridge did not answer /health in 90 s')
      await new Promise((done) => setTimeout(done, 100))
    }
    const olderSeats = await fetch(`http://127.0.0.1:${olderPort}/v1/seats`)
    await olderSeats.body?.cancel()
    assert.equal(olderSeats.status, 404, 'the older Bridge answers GET /v1/seats')
    terminal = startTerminal(binary, olderWorkspace, olderEnvironment)
    await terminal.waitFor(
      () => flat().includes('review and start'),
      'the review with a Bridge that has no GET /v1/seats',
      180_000,
    )
    assert.match(flat(), AGENT_NOTICE, `the review names no agent that cannot run\n${flat()}`)
    assert.equal(
      await olderSeatsCommand.runs(),
      1,
      'setup did not read the seats once with `cli-bridge --seats` after the 404',
    )
  } finally {
    terminal?.close()
    // Braid never stops the Bridge it starts; this check does.
    for (const pid of await processesUnder(root)) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // Already gone.
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
