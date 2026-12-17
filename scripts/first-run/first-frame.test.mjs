// A first run draws its first frame before setup's discovery answers. The built `braid` starts in a
// real terminal with a fresh HOME and an empty project, against a CLI Bridge that accepts
// connections and holds every answer until this check releases it, as a cold Bridge does while it
// reads each runner (6.4 to 7.9 s to the first frame in a fresh Tangle Sandbox with Braid 0.3.31).
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startTerminal } from './terminal.mjs'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const binary = join(repository, 'dist', 'bin', 'braid.js')
// Only the outer test watchdog bounds a wedged process. Each step observes a frame or Bridge request.
const HANG_TIMEOUT_MS = 120_000
const FIRST_RUN_FRAME = 'Connect a coding agent'

/** A Bridge that answers setup's discovery only once released, and records what was asked. */
async function heldBridge() {
  const asked = new Set()
  const requests = new EventEmitter()
  const held = []
  let released = false
  const answer = (path, response) => {
    const body = path.endsWith('/health')
      ? { status: 'ok', backends: [{ name: 'opencode', state: 'ready' }] }
      : path.endsWith('/models')
        ? {
            data: [
              {
                id: 'opencode/opencode/big-pickle',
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
    asked.add(path)
    requests.emit('request')
    if (released) answer(path, response)
    else held.push({ path, send: () => answer(path, response) })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    async waitForDiscovery(signal) {
      while (!['/v1/models', '/v1/seats', '/health'].every((path) => asked.has(path))) {
        await once(requests, 'request', { signal })
      }
    },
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
async function startFirstRun(root, endpoint, signal) {
  const home = join(root, 'home')
  const workspace = join(root, 'project')
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
  return startTerminal(
    binary,
    workspace,
    {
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
    signal,
  )
}

async function withFirstRun(signal, run) {
  await access(binary)
  const root = await mkdtemp(join(tmpdir(), 'braid-first-frame-'))
  const bridge = await heldBridge()
  let terminal
  try {
    terminal = await startFirstRun(root, bridge.endpoint, signal)
    await run(terminal, bridge, root)
  } finally {
    bridge.release()
    terminal?.close()
    await bridge.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

test('Enter on a checking route opens its review before the seat list arrives', {
  timeout: HANG_TIMEOUT_MS,
}, async (t) => {
  await withFirstRun(t.signal, async (terminal, bridge, root) => {
    const firstFrameMs = await terminal.waitFor(
      () => terminal.screen().includes(FIRST_RUN_FRAME),
      'first frame while the Bridge held its answers',
    )
    assert.equal(bridge.answered(), false)
    const keySent = performance.now()
    terminal.write('\r')
    const firstKeyMs = await terminal.waitFor(
      () => terminal.screen().includes('Waiting for opencode/opencode/big-pickle'),
      'selected route acknowledgement',
    )
    const postKeyMs = performance.now() - keySent
    await bridge.waitForDiscovery(t.signal)
    bridge.releaseCatalog()
    const setupMs = await terminal.waitFor(
      () => terminal.screen().includes('review and start'),
      'selected route review while seats are held',
    )
    assert.match(terminal.screen(), /big-pickle/u)
    const dir = join(root, 'home/.local/share/braid/setup')
    const [file] = await readdir(dir)
    const path = join(dir, file)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), [
      { route: 'opencode/opencode/big-pickle', ready: true },
    ])
    const restarted = await startFirstRun(root, bridge.endpoint, t.signal)
    try {
      await restarted.waitFor(
        () => restarted.screen().includes('opencode/opencode/big-pickle · checking'),
        'cached route under revalidation',
      )
      assert.doesNotMatch(restarted.screen(), /codex\/default/u)
    } finally {
      restarted.close()
    }
    process.stdout.write(
      `FIRST_FRAME ${JSON.stringify({ firstFrameMs, firstKeyMs, postKeyMs, reviewMs: setupMs })}\n`,
    )
  })
})

test('a route missing from discovery stays selected and explains its unavailability', {
  timeout: HANG_TIMEOUT_MS,
}, async (t) => {
  await withFirstRun(t.signal, async (terminal, bridge) => {
    await terminal.waitFor(() => terminal.screen().includes(FIRST_RUN_FRAME), 'setup picker')
    await terminal.keys('\u001b[B', '\r')
    await terminal.waitFor(
      () => terminal.screen().includes('Waiting for opencode/tangle-router/glm-5.3'),
      'pending selection',
    )
    bridge.release()
    await terminal.waitFor(
      () =>
        terminal
          .screen()
          .includes('› opencode/tangle-router/glm-5.3 · unavailable · absent from Bridge catalog'),
      'reason on the selected route',
    )
    assert.doesNotMatch(terminal.screen(), /review and start/u)
  })
})

test('Ctrl+C at the first frame ends Braid before the Bridge answers', {
  timeout: HANG_TIMEOUT_MS,
}, async (t) => {
  await withFirstRun(t.signal, async (terminal, bridge) => {
    await terminal.waitFor(() => terminal.screen().includes(FIRST_RUN_FRAME), 'first frame')
    terminal.write('\u0003')
    const exit = await terminal.waitForExit()
    assert.equal(exit?.exitCode, 130, `Ctrl+C did not end Braid\n${terminal.screen()}`)
    assert.equal(bridge.answered(), false)
  })
})
