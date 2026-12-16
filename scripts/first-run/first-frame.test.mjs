// A first run draws its first frame before setup's discovery answers. The built `braid` starts in a
// real terminal with a fresh HOME and an empty project, against a CLI Bridge that accepts
// connections and holds every answer until this check releases it, as a cold Bridge does while it
// reads each runner (6.4 to 7.9 s to the first frame in a fresh Tangle Sandbox with Braid 0.3.31).
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const binary = join(repository, 'dist', 'bin', 'braid.js')
const COLUMNS = 100
const ROWS = 32
/** A ceiling against a frame that waits for discovery, which never answers until released here. */
const FIRST_FRAME_LIMIT_MS = 10_000
const FIRST_RUN_FRAME = 'Checking for agents on this machine'
const SETUP_SCREEN = /review and start|choose an AgentProfile|Connect a coding agent/u

/** A Bridge that answers setup's discovery only once released, and records what was asked. */
async function heldBridge() {
  const asked = []
  const held = []
  let released = false
  const answer = (path, response) => {
    const body = path.endsWith('/health')
      ? { status: 'ok', backends: [{ name: 'opencode', state: 'ready' }] }
      : path.endsWith('/models')
        ? { data: [{ id: 'opencode/big-pickle', backend: 'opencode', default: true }] }
        : path.endsWith('/seats')
          ? []
          : undefined
    response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body ?? {}))
  }
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://bridge').pathname
    asked.push(path)
    if (released) answer(path, response)
    else held.push(() => answer(path, response))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    asked,
    answered: () => released,
    release: () => {
      released = true
      for (const send of held.splice(0)) send()
    },
    close: async () => {
      server.closeAllConnections()
      server.close()
      await once(server, 'close')
    },
  }
}

/** A stranger's first `braid`: fresh HOME and project, no Bridge on PATH, this Bridge endpoint. */
async function startFirstRun(root, endpoint) {
  const home = join(root, 'home')
  const workspace = join(root, 'project')
  await mkdir(home)
  await mkdir(workspace)
  const emulator = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const started = performance.now()
  const child = pty.spawn(process.execPath, [binary], {
    cwd: workspace,
    cols: COLUMNS,
    rows: ROWS,
    env: {
      HOME: home,
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      TERM: 'xterm-256color',
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      NODE_NO_WARNINGS: '1',
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_CACHE_HOME: join(home, '.cache'),
      BRAID_CLI_BRIDGE_ENDPOINT: endpoint,
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
    },
  })
  let exit
  const exited = new Promise((done) =>
    child.onExit((value) => {
      exit = value
      done(value)
    }),
  )
  child.onData((chunk) => emulator.write(chunk))
  const screen = () =>
    Array.from(
      { length: ROWS },
      (_, row) =>
        emulator.buffer.active
          .getLine(emulator.buffer.active.viewportY + row)
          ?.translateToString(true) ?? '',
    ).join('\n')
  const waitFor = async (predicate, label, timeoutMs) => {
    const deadline = performance.now() + timeoutMs
    while (!predicate()) {
      assert.equal(exit, undefined, `braid exited before ${label}\n${screen()}`)
      assert.ok(performance.now() < deadline, `no ${label} in ${timeoutMs} ms\n${screen()}`)
      await new Promise((done) => setTimeout(done, 20))
    }
    return performance.now() - started
  }
  return {
    screen,
    waitFor,
    exited,
    write: (data) => child.write(data),
    close: () => {
      if (exit === undefined) child.kill()
      emulator.dispose()
    },
  }
}

async function withFirstRun(run) {
  await access(binary)
  const root = await mkdtemp(join(tmpdir(), 'braid-first-frame-'))
  const bridge = await heldBridge()
  let terminal
  try {
    terminal = await startFirstRun(root, bridge.endpoint)
    await run(terminal, bridge)
  } finally {
    bridge.release()
    terminal?.close()
    await bridge.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

test('a first run draws its frame while setup still waits for the Bridge', {
  timeout: 120_000,
}, async () => {
  await withFirstRun(async (terminal, bridge) => {
    const firstFrameMs = await terminal.waitFor(
      () => terminal.screen().includes(FIRST_RUN_FRAME),
      'first frame while the Bridge held its answers',
      FIRST_FRAME_LIMIT_MS,
    )
    assert.equal(bridge.answered(), false)
    // Setup's discovery is under way and still unanswered; the frame stays and takes no keys.
    await terminal.waitFor(
      () => bridge.asked.includes('/v1/models'),
      'catalog request from setup',
      60_000,
    )
    terminal.write('\r')
    assert.match(terminal.screen(), new RegExp(FIRST_RUN_FRAME, 'u'))
    assert.doesNotMatch(terminal.screen(), /braid setup/u)
    bridge.release()
    const setupMs = await terminal.waitFor(
      () => SETUP_SCREEN.test(terminal.screen()),
      'setup screen after the Bridge answered',
      60_000,
    )
    const setup = terminal.screen()
    assert.match(setup, /braid setup/u)
    assert.doesNotMatch(setup, new RegExp(FIRST_RUN_FRAME, 'u'))
    // The Enter typed at the first frame chose nothing: setup still offers its first choice.
    assert.doesNotMatch(setup, /selection applied|model validation at/u)
    process.stdout.write(`FIRST_FRAME ${JSON.stringify({ firstFrameMs, setupMs })}\n`)
  })
})

test('Ctrl+C at the first frame ends Braid before the Bridge answers', {
  timeout: 60_000,
}, async () => {
  await withFirstRun(async (terminal, bridge) => {
    await terminal.waitFor(
      () => terminal.screen().includes(FIRST_RUN_FRAME),
      'first frame',
      FIRST_FRAME_LIMIT_MS,
    )
    terminal.write('\u0003')
    const exit = await Promise.race([
      terminal.exited,
      new Promise((done) => setTimeout(() => done('running'), 5_000)),
    ])
    assert.equal(exit?.exitCode, 130, `Ctrl+C did not end Braid\n${terminal.screen()}`)
    assert.equal(bridge.answered(), false)
  })
})
