// A first run draws its first frame before setup's discovery answers. The built `braid` starts in a
// real terminal with a fresh HOME and an empty project, against a CLI Bridge that accepts
// connections and holds every answer until this check releases it, as a cold Bridge does while it
// reads each runner (6.4 to 7.9 s to the first frame in a fresh Tangle Sandbox with Braid 0.3.31).
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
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
const FIRST_RUN_FRAME = 'Connect a coding agent'

/** A Bridge that answers setup's discovery only once released, and records what was asked. */
async function heldBridge() {
  const asked = []
  const held = []
  let released = false
  const answer = (path, response) => {
    const body = path.endsWith('/health')
      ? { status: 'ok', backends: [{ name: 'opencode', state: 'ready' }] }
      : path.endsWith('/models')
        ? {
            data: [
              {
                id: 'opencode/tangle-router/glm-5.3',
                backend: 'opencode',
                default: true,
                authentication: { status: 'configured' },
              },
            ],
          }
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
    else held.push({ path, send: () => answer(path, response) })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    asked,
    answered: () => released,
    releaseCatalog: () => {
      for (const row of [...held]) {
        if (row.path.endsWith('/seats')) continue
        held.splice(held.indexOf(row), 1)
        row.send()
      }
    },
    release: () => {
      released = true
      for (const row of held.splice(0)) row.send()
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
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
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
    await run(terminal, bridge, root)
  } finally {
    bridge.release()
    terminal?.close()
    await bridge.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

test('Enter on a checking route opens its review before the seat list arrives', {
  timeout: 120_000,
}, async () => {
  await withFirstRun(async (terminal, bridge, root) => {
    const firstFrameMs = await terminal.waitFor(
      () => terminal.screen().includes(FIRST_RUN_FRAME),
      'first frame while the Bridge held its answers',
      FIRST_FRAME_LIMIT_MS,
    )
    assert.equal(bridge.answered(), false)
    terminal.write('\r')
    const firstKeyMs = await terminal.waitFor(
      () => terminal.screen().includes('Waiting for opencode/tangle-router/glm-5.3'),
      'selected route acknowledgement',
      1_500,
    )
    await terminal.waitFor(
      () =>
        bridge.asked.includes('/v1/models') &&
        bridge.asked.includes('/v1/seats') &&
        bridge.asked.includes('/health'),
      'pending discovery',
      60_000,
    )
    bridge.releaseCatalog()
    const setupMs = await terminal.waitFor(
      () => terminal.screen().includes('review and start'),
      'selected route review while seats are held',
      10_000,
    )
    assert.match(terminal.screen(), /glm-5\.3/u)
    const dir = join(root, 'home/.local/share/braid/setup')
    const [file] = await readdir(dir)
    const path = join(dir, file)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), [
      { route: 'opencode/tangle-router/glm-5.3', ready: true },
    ])
    const restarted = await startFirstRun(root, bridge.endpoint)
    try {
      await restarted.waitFor(
        () => restarted.screen().includes('opencode/tangle-router/glm-5.3 · checking'),
        'cached route under revalidation',
        FIRST_FRAME_LIMIT_MS,
      )
      assert.doesNotMatch(restarted.screen(), /codex\/default/u)
    } finally {
      restarted.close()
    }
    process.stdout.write(
      `FIRST_FRAME ${JSON.stringify({ firstFrameMs, firstKeyMs, reviewMs: setupMs })}\n`,
    )
  })
})

test('a route missing from discovery stays selected and explains its unavailability', async () => {
  await withFirstRun(async (terminal, bridge) => {
    await terminal.waitFor(
      () => terminal.screen().includes(FIRST_RUN_FRAME),
      'setup picker',
      FIRST_FRAME_LIMIT_MS,
    )
    terminal.write('\u001b[B')
    terminal.write('\r')
    await terminal.waitFor(
      () => terminal.screen().includes('Waiting for opencode/opencode/big-pickle'),
      'pending selection',
      1_500,
    )
    bridge.release()
    await terminal.waitFor(
      () =>
        terminal
          .screen()
          .includes('› opencode/opencode/big-pickle · unavailable · absent from Bridge catalog'),
      'reason on the selected route',
      10_000,
    )
    assert.doesNotMatch(terminal.screen(), /review and start/u)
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
