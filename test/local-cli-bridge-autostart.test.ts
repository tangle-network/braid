import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'

// Real executable and terminal at 90x24. The only stand-in is `cli-bridge` on PATH: a small
// HTTP server that answers /health and /v1/models where Braid asks it to listen.
//
// Braid prefers the Bridge package installed beside it, so the PATH cases hide that package with a
// Node resolve hook, as on a machine where only a global `cli-bridge` exists.
const HIDE_BRIDGE_PACKAGE = `
import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tangle-network/cli-bridge') {
      throw Object.assign(new Error('Cannot find package ' + specifier), {
        code: 'ERR_MODULE_NOT_FOUND',
      })
    }
    return next(specifier, context)
  },
})
`

const COLUMNS = 90
const ROWS = 24
const SETUP_URL =
  'https://github.com/tangle-network/braid/blob/main/docs/getting-started.md#start-cli-bridge'

const FAKE_BRIDGE = `
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
const host = process.env.BRIDGE_HOST
const port = Number(process.env.BRIDGE_PORT)
const record = process.env.FAKE_BRIDGE_RECORD
const server = createServer((request, response) => {
  // Any other route, such as /v1/seats, gets the 404 a Bridge without it answers.
  const body =
    request.url?.split('?')[0] === '/health'
      ? { status: 'ok', backends: [{ name: 'pi', state: 'ready' }] }
      : request.url === '/v1/models'
        ? { data: [{ id: 'pi/openai/gpt-5', backend: 'pi' }] }
        : undefined
  response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body ?? {}))
})
server.listen(port, host, () => {
  console.log('fake cli-bridge listening on ' + host + ':' + port)
  writeFileSync(record, JSON.stringify({
    pid: process.pid,
    host,
    port,
    cwd: process.cwd(),
    backends: process.env.BRIDGE_BACKENDS,
    dataDir: process.env.BRIDGE_DATA_DIR,
    readyCacheTtlMs: process.env.BRIDGE_HEALTH_READY_CACHE_TTL_MS,
    braidVariables: Object.keys(process.env).filter((key) => key.startsWith('BRAID_')),
  }))
})
`

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

interface Scenario {
  /** Node arguments that hide the installed Bridge package from Braid. */
  readonly hideBridgePackage: readonly string[]
  readonly root: string
  readonly endpoint: string
  readonly record: string
  readonly dataHome: string
  readonly path: string
}

async function scenario(withFakeBridge: boolean): Promise<Scenario> {
  const root = await mkdtemp(join(tmpdir(), 'braid-bridge-autostart-'))
  const bin = join(root, 'bin')
  await mkdir(bin)
  await mkdir(join(root, 'workspace'))
  const record = join(root, 'fake-bridge.json')
  const hook = join(root, 'hide-bridge-package.mjs')
  await writeFile(hook, HIDE_BRIDGE_PACKAGE)
  if (withFakeBridge) {
    const script = join(root, 'fake-bridge.mjs')
    await writeFile(script, FAKE_BRIDGE)
    const launcher = join(bin, 'cli-bridge')
    await writeFile(launcher, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`)
    await chmod(launcher, 0o755)
  }
  return {
    hideBridgePackage: ['--import', pathToFileURL(hook).href],
    root,
    endpoint: `http://127.0.0.1:${await freePort()}`,
    record,
    dataHome: join(root, 'data'),
    // Only the scenario's own bin can hold a cli-bridge.
    path: [bin, '/usr/bin', '/bin'].join(':'),
  }
}

function startBraid(setup: Scenario, nodeArguments: readonly string[] = []) {
  const workspace = join(setup.root, 'workspace')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: setup.path,
    TERM: 'xterm-256color',
    NO_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    BRAID_CLI_BRIDGE_ENDPOINT: setup.endpoint,
    BRAID_STATE_PATH: join(workspace, 'state.sqlite'),
    XDG_CONFIG_HOME: join(setup.root, 'config'),
    XDG_DATA_HOME: setup.dataHome,
    FAKE_BRIDGE_RECORD: setup.record,
  }
  delete env.FORCE_COLOR
  delete env.BRIDGE_BACKENDS
  delete env.BRIDGE_DATA_DIR
  const emulator = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const child = pty.spawn(
    process.execPath,
    [
      ...nodeArguments,
      resolve('dist/bin/braid.js'),
      '--workspace',
      workspace,
      '--config',
      join(workspace, 'config.json'),
    ],
    { cwd: workspace, env, cols: COLUMNS, rows: ROWS },
  )
  let exited = false
  const closed = new Promise<void>((resolve) =>
    child.onExit(() => {
      exited = true
      resolve()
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
  const waitFor = async (predicate: () => boolean, label: string) => {
    const deadline = Date.now() + 30_000
    while (!predicate()) {
      assert.ok(!exited && Date.now() < deadline, `${label}\n${screen()}`)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  return {
    screen,
    waitFor,
    write: (data: string) => child.write(data),
    close: async () => {
      if (!exited) child.kill()
      await closed
      emulator.dispose()
    },
  }
}

test('without the Bridge package, Local CLI Bridge starts cli-bridge from PATH', {
  timeout: 90_000,
}, async () => {
  const setup = await scenario(true)
  const braid = startBraid(setup, setup.hideBridgePackage)
  let bridgePid: number | undefined
  try {
    await braid.waitFor(() => braid.screen().includes('choose an AgentProfile'), 'profile step')
    // The profile came from the started bridge's catalog.
    assert.match(braid.screen(), /openai\/gpt-5/u)
    const started = JSON.parse(await readFile(setup.record, 'utf8')) as {
      pid: number
      host: string
      port: number
      cwd: string
      backends: string
      dataDir: string
      readyCacheTtlMs: string
      braidVariables: string[]
    }
    bridgePid = started.pid
    assert.equal(started.host, '127.0.0.1')
    assert.equal(String(started.port), new URL(setup.endpoint).port)
    assert.equal(started.backends, 'claude,codex,opencode,pi')
    assert.deepEqual(started.braidVariables, [])
    const bridgeDirectory = join(setup.dataHome, 'braid', 'cli-bridge')
    assert.equal(started.cwd, bridgeDirectory)
    assert.equal(started.dataDir, join(bridgeDirectory, 'data'))
    // A started Bridge reuses each runner's readiness probe for 30 s instead of rerunning it per request.
    assert.equal(started.readyCacheTtlMs, '30000')
    assert.match(
      await readFile(join(bridgeDirectory, 'cli-bridge.log'), 'utf8'),
      /fake cli-bridge listening on 127\.0\.0\.1:/u,
    )

    braid.write('\r')
    await braid.waitFor(() => braid.screen().includes('choose a connection'), 'connection step')
    assert.match(braid.screen(), /CLI · healthy/u)
    braid.write('\r')
    await braid.waitFor(() => braid.screen().includes('review and start'), 'review step')
  } finally {
    await braid.close()
  }
  // The started bridge is detached: it keeps serving after Braid's terminal closes.
  assert.ok(bridgePid !== undefined)
  assert.ok(alive(bridgePid), 'the started bridge exited with Braid')
  process.kill(bridgePid, 'SIGTERM')
  await rm(setup.root, { recursive: true, force: true })
})

test('with no Bridge package or cli-bridge on PATH, setup says a bridge is needed', {
  timeout: 60_000,
}, async () => {
  const setup = await scenario(false)
  const braid = startBraid(setup, setup.hideBridgePackage)
  try {
    await braid.waitFor(
      () => braid.screen().includes('A CLI Bridge must be installed or running.'),
      'missing-bridge line',
    )
    // The link wraps inside the setup panel instead of being cut off.
    const joined = () =>
      braid
        .screen()
        .split('\n')
        .map((line) => line.trim())
        .join('')
    await braid.waitFor(() => joined().includes(SETUP_URL), 'setup link')
    const screen = braid.screen()
    assert.doesNotMatch(screen, /^\s+at\s/mu, 'stack trace on screen')
    assert.doesNotMatch(
      screen,
      /(?:^|[\s(])\/(?:home|tmp|Users|var|private|opt|usr|etc|root|mnt)\//mu,
      'absolute path on screen',
    )
    assert.ok(!screen.includes(setup.root), 'scenario path on screen')
    assert.ok(!(await exists(join(setup.dataHome, 'braid', 'cli-bridge'))))
  } finally {
    await braid.close()
    await rm(setup.root, { recursive: true, force: true })
  }
})

test('a bridge that already answers is used, and Braid starts none', {
  timeout: 60_000,
}, async () => {
  const setup = await scenario(true)
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      request.url?.split('?')[0] === '/health'
        ? JSON.stringify({ status: 'ok', backends: [{ name: 'pi', state: 'ready' }] })
        : JSON.stringify({ data: [{ id: 'pi/openai/gpt-5', backend: 'pi' }] }),
    )
  })
  server.listen(Number(new URL(setup.endpoint).port), '127.0.0.1')
  await once(server, 'listening')
  const braid = startBraid(setup)
  try {
    await braid.waitFor(() => braid.screen().includes('choose an AgentProfile'), 'profile step')
    assert.match(braid.screen(), /openai\/gpt-5/u)
    assert.ok(!(await exists(setup.record)), 'Braid started a second bridge')
    assert.ok(!(await exists(join(setup.dataHome, 'braid', 'cli-bridge'))))
  } finally {
    await braid.close()
    server.close()
    await rm(setup.root, { recursive: true, force: true })
  }
})
