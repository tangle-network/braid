import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

// First run on Linux with no keyring, through the real executable and terminal. The keyring is
// absent the way it is in a container: the native keyring module cannot be loaded, so Braid's own
// availability probe fails. The Bridge package is hidden too, so the loopback test Bridge is the
// only one. Setup states the key file on review, writes nothing before the confirm, creates it on
// the confirm, and a restart reopens the encrypted database with it.

const COLUMNS = 120
const ROWS = 40
const HIDE_MODULES = `
import { registerHooks } from 'node:module'
const hidden = new Set(['@napi-rs/keyring', '@tangle-network/cli-bridge'])
registerHooks({
  resolve(specifier, context, next) {
    if (hidden.has(specifier)) {
      throw Object.assign(new Error('Cannot find package ' + specifier), {
        code: 'ERR_MODULE_NOT_FOUND',
      })
    }
    return next(specifier, context)
  },
})
`

interface Machine {
  readonly root: string
  readonly home: string
  readonly project: string
  readonly keyPath: string
  readonly env: NodeJS.ProcessEnv
  readonly hook: string
}

async function freshMachine(endpoint: string): Promise<Machine> {
  const root = await mkdtemp(join(tmpdir(), 'braid-first-run-key-'))
  const home = join(root, 'home')
  const project = join(home, 'project')
  await mkdir(project, { recursive: true })
  const hook = join(root, 'hide-modules.mjs')
  await writeFile(hook, HIDE_MODULES)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    NODE_NO_WARNINGS: '1',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    BRAID_CLI_BRIDGE_ENDPOINT: endpoint,
    ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
  }
  return {
    root,
    home,
    project,
    keyPath: join(home, '.config', 'braid', 'database.key'),
    env,
    hook,
  }
}

function startBraid(machine: Machine, cwd: string, args: readonly string[] = []) {
  const emulator = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const child = pty.spawn(
    process.execPath,
    ['--import', pathToFileURL(machine.hook).href, resolve('dist/bin/braid.js'), ...args],
    { cwd, env: machine.env, cols: COLUMNS, rows: ROWS },
  )
  let exited = false
  let output = ''
  child.onExit(() => {
    exited = true
  })
  child.onData((chunk) => {
    output += chunk
    emulator.write(chunk)
  })
  const screen = () =>
    Array.from(
      { length: ROWS },
      (_, row) =>
        emulator.buffer.active
          .getLine(emulator.buffer.active.viewportY + row)
          ?.translateToString(true) ?? '',
    ).join('\n')
  // Long lines wrap inside the setup panel; joined text keeps a path whole.
  const joined = () =>
    screen()
      .split('\n')
      .map((line) => line.trim())
      .join(' ')
      .replace(/\s+/gu, ' ')
  const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      assert.ok(!exited, `braid exited before ${label}\n${screen()}`)
      assert.ok(Date.now() < deadline, `timed out waiting for ${label}\n${screen()}`)
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  return {
    screen,
    joined,
    output: () => output,
    waitFor,
    write: (data: string) => child.write(data),
    close: () => {
      if (!exited) child.kill()
      emulator.dispose()
    },
  }
}

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return filesUnder(path)
      return entry.isFile() ? [path] : []
    }),
  )
  return nested.flat()
}

async function startBridge() {
  return startRuntimeBridgeServer({
    advertisedModels: [
      {
        id: 'pi/openai/gpt-5',
        backend: 'pi',
        authentication: { status: 'authenticated', authMode: 'subscription' },
      },
    ],
    // Setup's bounded validation asks for exactly OK; the typed task gets the reply.
    answerValidation: true,
    responseText: (body) =>
      JSON.stringify(body).includes('Braid model validation') ? 'OK' : 'KEY_FILE_FIRST_REPLY',
  })
}

const notice = (path: string) =>
  `No keyring on this machine: applying creates the database key at ${path}, readable only by you.`

test('no keyring: one confirm creates the key file, a typed task streams, restart reopens', {
  skip: process.platform !== 'linux',
  timeout: 120_000,
}, async () => {
  const bridge = await startBridge()
  const machine = await freshMachine(bridge.endpoint)
  let braid = startBraid(machine, machine.project)
  try {
    await braid.waitFor(() => braid.screen().includes('review and start'), 'the review screen')
    await braid.waitFor(() => braid.joined().includes(notice(machine.keyPath)), 'the key notice')
    // Stated, not written: nothing exists before the confirm.
    await assert.rejects(lstat(machine.keyPath), { code: 'ENOENT' })

    braid.write('\r')
    await braid.waitFor(() => braid.screen().includes('selection applied'), 'setup applied')
    // The stranger's next step is the task itself: typing on the applied screen closes it and
    // keeps the keystrokes, so no separate Close is needed.
    braid.write('K')
    await braid.waitFor(() => !braid.screen().includes('selection applied'), 'setup closed')
    braid.write('EY_FILE_FIRST_PROMPT')
    await braid.waitFor(() => braid.screen().includes('KEY_FILE_FIRST_PROMPT'), 'the typed task')
    braid.write('\r')
    await braid.waitFor(
      () =>
        braid.screen().includes('KEY_FILE_FIRST_REPLY') && braid.screen().includes('new message'),
      'the first streamed reply',
    )
    const created = await lstat(machine.keyPath)
    assert.ok(created.isFile())
    assert.equal(created.mode & 0o777, 0o600)
    assert.equal(created.size, 32)
    assert.equal((await stat(join(machine.home, '.config', 'braid'))).mode & 0o777, 0o700)
    const key = await readFile(machine.keyPath)
    const digest = createHash('sha256').update(key).digest('hex')
    const firstOutput = braid.output()
    braid.close()

    // A restart needs no flag and no setup: the saved path reopens the encrypted database.
    braid = startBraid(machine, machine.project)
    await braid.waitFor(() => braid.screen().includes('new message'), 'the reopened conversation')
    assert.doesNotMatch(braid.screen(), /review and start|No keyring/u)
    const reopened = await lstat(machine.keyPath)
    assert.equal(reopened.mtimeMs, created.mtimeMs)
    assert.equal(
      createHash('sha256')
        .update(await readFile(machine.keyPath))
        .digest('hex'),
      digest,
    )

    // The key value is in no file Braid wrote and on no screen it drew.
    const encodings = [key.toString('hex'), key.toString('base64')]
    for (const file of await filesUnder(machine.home)) {
      if (file === machine.keyPath) continue
      // The reopened Braid is still running and replaces its state file by rename, so a temporary
      // file can be gone between the listing and this read; its bytes are in the file it became.
      const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (bytes === undefined) continue
      assert.equal(bytes.indexOf(key), -1, `raw key bytes in ${file}`)
      const text = bytes.toString('latin1')
      for (const encoded of encodings) assert.ok(!text.includes(encoded), `encoded key in ${file}`)
    }
    for (const encoded of encodings) {
      assert.ok(!firstOutput.includes(encoded) && !braid.output().includes(encoded))
    }
    key.fill(0)
  } finally {
    braid.close()
    await bridge.close()
    await rm(machine.root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('with no keyring, setup refuses an unsafe key path, names the fix, and changes nothing', {
  skip: process.platform !== 'linux',
  timeout: 180_000,
}, async () => {
  const bridge = await startBridge()
  const machines: Machine[] = []
  try {
    const cases: ReadonlyArray<{
      readonly name: string
      readonly arrange: (machine: Machine) => Promise<void>
      readonly cwd: (machine: Machine) => string
      readonly fix: RegExp
      readonly unchanged: (machine: Machine) => Promise<void>
    }> = [
      {
        name: 'a symbolic link',
        arrange: async (machine) => {
          await mkdir(join(machine.home, '.config', 'braid'), { recursive: true, mode: 0o700 })
          await writeFile(join(machine.root, 'elsewhere.key'), 'not a key', { mode: 0o600 })
          await symlink(join(machine.root, 'elsewhere.key'), machine.keyPath)
        },
        cwd: (machine) => machine.project,
        fix: /symbolic link.*Remove the link, then apply again/u,
        unchanged: async (machine) => {
          assert.equal(await readlink(machine.keyPath), join(machine.root, 'elsewhere.key'))
          assert.equal(await readFile(join(machine.root, 'elsewhere.key'), 'utf8'), 'not a key')
        },
      },
      {
        name: 'a file other users can read',
        arrange: async (machine) => {
          await mkdir(join(machine.home, '.config', 'braid'), { recursive: true, mode: 0o700 })
          await writeFile(machine.keyPath, 'x'.repeat(64), { mode: 0o644 })
          await chmod(machine.keyPath, 0o644)
        },
        cwd: (machine) => machine.project,
        fix: /can be read by other users\. Run: chmod 600 /u,
        unchanged: async (machine) => {
          assert.equal((await lstat(machine.keyPath)).mode & 0o777, 0o644)
          assert.equal(await readFile(machine.keyPath, 'utf8'), 'x'.repeat(64))
        },
      },
      {
        name: 'a path inside the project',
        // Opening Braid in the home folder makes the home folder the project.
        arrange: async () => {},
        cwd: (machine) => machine.home,
        fix: /is inside this project .*Start Braid from your project folder/u,
        unchanged: async (machine) => {
          await assert.rejects(lstat(machine.keyPath), { code: 'ENOENT' })
        },
      },
    ]
    for (const scenario of cases) {
      const machine = await freshMachine(bridge.endpoint)
      machines.push(machine)
      await scenario.arrange(machine)
      const braid = startBraid(machine, scenario.cwd(machine), ['--prompt', 'NEVER_SENT'])
      try {
        await braid.waitFor(
          () => braid.joined().includes(notice(machine.keyPath)),
          `the key notice (${scenario.name})`,
        )
        braid.write('\r')
        // The PTY can publish the refusal heading before the wrapped remedy reaches the viewport.
        await braid.waitFor(() => {
          const frame = braid.joined()
          return (
            frame.includes('Setup did not create the database key.') &&
            scenario.fix.test(frame) &&
            frame.includes('--database-key-file')
          )
        }, `the complete refusal and remedy (${scenario.name})`)
        assert.doesNotMatch(
          braid.screen(),
          /^\s+at\s/mu,
          `stack trace on screen (${scenario.name})`,
        )
        await scenario.unchanged(machine)
      } finally {
        braid.close()
      }
    }
  } finally {
    await bridge.close()
    for (const machine of machines) {
      await rm(machine.root, { recursive: true, force: true, maxRetries: 5 })
    }
  }
})
