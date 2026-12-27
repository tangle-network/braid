/**
 * A runner's own terminal on a Local CLI Bridge connection, through the shipped entry: the built
 * `braid` in a pseudo-terminal at 80x24, the Bridge package Braid installs, started the way Braid
 * starts it, and the pseudo-terminal that Bridge opens for the runner. The one stand-in is the
 * runner's binary: a small terminal program that calls no model.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'
import { resolveCliBridgeCommand } from '../src/adapters/connections/local-cli-bridge-launcher.js'
import {
  createBraidRpcHome,
  startBraidRpc,
  type BraidRpcProcess,
} from './support/braid-rpc-process.js'

const COLUMNS = 80
const ROWS = 24
const DETACH = '\u001d'
/** Braid's composer footer, on screen whenever Braid holds the terminal. */
const COMPOSER = /type \/ for/iu
// The terminal library turns bracketed paste on when Braid takes the screen and off when Braid
// hands it to a runner, so these two sequences mark each handover in the bytes Braid wrote.
const TOOK_SCREEN = '\u001b[?2004h'
const GAVE_SCREEN = '\u001b[?2004l'

interface Runner {
  readonly harness: 'claude-code' | 'codex' | 'pi' | 'opencode'
  /** The Bridge's name for the runner's backend, and the variable that names its binary. */
  readonly backend: string
  readonly binary: string
  readonly model: string
}

const RUNNERS: readonly Runner[] = [
  { harness: 'claude-code', backend: 'claude', binary: 'CLAUDE_BIN', model: 'claude-opus-5-5' },
  { harness: 'codex', backend: 'codex', binary: 'CODEX_BIN', model: 'gpt-5.5' },
  { harness: 'pi', backend: 'pi', binary: 'PI_BIN', model: 'openai/gpt-5' },
  {
    harness: 'opencode',
    backend: 'opencode',
    binary: 'OPENCODE_BIN',
    model: 'anthropic/claude-opus-5-5',
  },
]

/**
 * The runner's binary. Started in a terminal it names itself and its size, repeats its opening
 * prompt, answers each typed line and leaves on `quit`. Started any other way (a version or
 * sign-in probe) it has nothing to draw. Each terminal start adds a line to a file, so a test can
 * count runner processes.
 *
 * Told a session id, as Claude Code is, it also keeps that runner's own session record: each
 * line becomes a turn whose answer, `noted: <line>`, is never drawn on the terminal. Those words
 * can reach Braid's screen only through the record the Bridge reads beside the terminal.
 */
const STAND_IN = String.raw`
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
if (!process.stdin.isTTY) process.exit(0)
const name = path.basename(process.argv[1])
fs.appendFileSync(process.env.TERMINAL_STAND_IN_STARTS, name + '\n')
const args = process.argv.slice(2)
const valued = new Set(['--session-id', '--model'])
const words = args.filter((arg, index) => !arg.startsWith('--') && !valued.has(args[index - 1]))
const sessionId = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : undefined
const cwd = process.cwd()
const file = sessionId === undefined ? undefined : path.join(
  process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl')
if (file !== undefined) fs.mkdirSync(path.dirname(file), { recursive: true })
let turn = 0
const record = (type, message) => fs.appendFileSync(file, JSON.stringify({
  type, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd, sessionId, message }) + '\n')
const note = (text) => {
  if (file === undefined) return
  turn += 1
  record('user', { role: 'user', content: text })
  record('assistant', { id: 'msg_' + turn, role: 'assistant', model: 'stand-in',
    content: [{ type: 'text', text: 'noted: ' + text }], stop_reason: 'end_turn',
    usage: { input_tokens: 23, output_tokens: 13 } })
}
const say = (text) => process.stdout.write(text + '\r\n')
const size = () => say(name + ' terminal ' + process.stdout.columns + 'x' + process.stdout.rows)
size()
process.stdout.on('resize', size)
if (words[0]) {
  say('asked: ' + words[0])
  note(words[0])
}
process.stdin.setRawMode(true)
process.stdin.on('end', () => process.exit(0))
let line = ''
process.stdin.on('data', (chunk) => {
  const text = chunk.toString('utf8').replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '')
  for (const char of text) {
    if (char === '\r') {
      const done = line
      line = ''
      if (done === 'quit') process.exit(0)
      say('heard: ' + done)
      note(done)
    } else if (char >= ' ') line += char
  }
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

interface Bridge {
  readonly endpoint: string
  /** One line per runner process the Bridge started in a terminal. */
  readonly starts: string
  log(): string
  close(): Promise<void>
}

/** The Bridge's own verdict that it cannot run a runner on this host, in its words. */
interface BridgeRefusal {
  readonly unavailable: string
}

interface BridgeHealth {
  readonly backends?: readonly {
    readonly name?: string
    readonly state?: string
    readonly detail?: string
  }[]
}

/** The Bridge package Braid installs, serving one runner whose binary is the stand-in. */
async function startBridge(root: string, runner: Runner): Promise<Bridge | BridgeRefusal> {
  const command = resolveCliBridgeCommand()
  assert.equal(command?.source, 'package', 'the Bridge package Braid installs was not found')
  assert.ok(command)
  await mkdir(join(root, 'bin'))
  await mkdir(join(root, 'home'))
  const standIn = join(root, 'bin', runner.harness)
  await writeFile(standIn, `#!${process.execPath}\n${STAND_IN}`, { mode: 0o755 })
  const starts = join(root, 'runner-starts.log')
  await writeFile(starts, '')
  const port = await freePort()
  const endpoint = `http://127.0.0.1:${port}`
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('BRAID_')),
  )
  const child = spawn(command.file, [...command.args], {
    cwd: root,
    env: {
      ...inherited,
      HOME: join(root, 'home'),
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_PORT: String(port),
      BRIDGE_BACKENDS: runner.backend,
      BRIDGE_DATA_DIR: join(root, 'bridge-data'),
      BRIDGE_TRACE: 'off',
      BRIDGE_JAIL_MODE: 'off',
      [runner.binary]: standIn,
      CLAUDE_CONFIG_DIR: join(root, 'claude-home'),
      TERMINAL_STAND_IN_STARTS: starts,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let exited = false
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  const exit = once(child, 'exit').then(() => {
    exited = true
  })
  const close = async (): Promise<void> => {
    if (!exited) child.kill('SIGTERM')
    await Promise.race([exit, new Promise((done) => setTimeout(done, 5_000))])
    if (!exited) child.kill('SIGKILL')
    await exit
  }
  const deadline = Date.now() + 60_000
  for (;;) {
    const health = await fetch(`${endpoint}/health?ready=1`, {
      signal: AbortSignal.timeout(2_000),
    }).then(
      async (response) => ({
        ok: response.ok,
        body: (await response.json().catch(() => undefined)) as BridgeHealth | undefined,
      }),
      () => undefined,
    )
    if (health?.ok) break
    const verdict = health?.body?.backends?.find((backend) => backend.name === runner.backend)
    if (verdict?.state === 'unavailable') {
      await close()
      return { unavailable: verdict.detail ?? 'unavailable' }
    }
    if (exited || Date.now() > deadline) {
      await close()
      assert.fail(`the Bridge never answered /health:\n${output.slice(-2_000)}`)
    }
    await new Promise((done) => setTimeout(done, 100))
  }
  return { endpoint, starts, log: () => output.slice(-2_000), close }
}

interface Setup {
  readonly workspace: string
  readonly arguments: readonly string[]
  readonly environment: NodeJS.ProcessEnv
}

/** Braid's private state and one Local CLI Bridge connection; a restarted Braid reuses both. */
async function braidSetup(root: string, runner: Runner, endpoint: string): Promise<Setup> {
  const workspace = join(root, 'workspace')
  const run = join(root, 'run')
  await mkdir(workspace)
  await mkdir(run)
  await writeFile(join(run, 'db.key'), 'c'.repeat(64), { mode: 0o600 })
  const profile = join(run, 'profile.json')
  await writeFile(
    profile,
    JSON.stringify({
      name: 'bridge-terminal',
      harness: runner.harness,
      model: { default: runner.model },
    }),
    { mode: 0o600 },
  )
  const now = new Date().toISOString()
  const id = 'connection-bridge-terminal'
  const config = join(run, 'braid.json')
  await writeFile(
    config,
    JSON.stringify({
      connectionId: id,
      databaseKeyFile: join(run, 'db.key'),
      connections: [
        {
          id,
          kind: 'cli-bridge',
          name: 'Local CLI Bridge',
          endpoint,
          createdAt: now,
          updatedAt: now,
          lastHealth: { status: 'unknown' },
          providerOptions: { transport: 'local', capabilityHints: ['stream', 'usage'] },
        },
      ],
    }),
    { mode: 0o600 },
  )
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    TERM: 'xterm-256color',
    NO_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    BRAID_CLI_BRIDGE_ENDPOINT: endpoint,
    BRAID_STATE_PATH: join(run, 'braid.sqlcipher'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
  }
  delete environment.FORCE_COLOR
  return {
    workspace,
    arguments: [
      resolve('dist/bin/braid.js'),
      '--workspace',
      workspace,
      '--config',
      config,
      '--profile',
      profile,
      '--runner',
      runner.harness,
    ],
    environment,
  }
}

/** Every byte the test's Braid processes wrote, as one asciicast recording. */
class Recording {
  readonly #startedAt = performance.now()
  readonly #events: [number, 'o', string][] = []

  add(chunk: string): void {
    const at = Number(((performance.now() - this.#startedAt) / 1000).toFixed(6))
    this.#events.push([at, 'o', chunk])
  }

  cast(title: string): string {
    const header = { version: 2, width: COLUMNS, height: ROWS, title, idle_time_limit: 1 }
    return `${[header, ...this.#events].map((entry) => JSON.stringify(entry)).join('\n')}\n`
  }
}

function startBraid(setup: Setup, recording: Recording, bridge: Bridge) {
  const emulator = new xterm.Terminal({ cols: COLUMNS, rows: ROWS, allowProposedApi: true })
  const child = pty.spawn(process.execPath, [...setup.arguments], {
    name: 'xterm-256color',
    cwd: setup.workspace,
    env: setup.environment,
    cols: COLUMNS,
    rows: ROWS,
  })
  let output = ''
  let exited = false
  const exit = new Promise<void>((done) => {
    child.onExit(() => {
      exited = true
      done()
    })
  })
  child.onData((chunk) => {
    output += chunk
    recording.add(chunk)
    emulator.write(chunk)
  })
  const screen = (): string =>
    Array.from(
      { length: ROWS },
      (_, row) =>
        emulator.buffer.active
          .getLine(emulator.buffer.active.viewportY + row)
          ?.translateToString(true) ?? '',
    ).join('\n')
  const until = async (label: string, ready: () => boolean): Promise<void> => {
    const deadline = Date.now() + 30_000
    while (!ready()) {
      if (exited || Date.now() > deadline) {
        assert.fail(
          `${label}${exited ? ' (Braid exited)' : ''}\n--- screen\n${screen()}\n` +
            `--- last bytes\n${JSON.stringify(output.slice(-400))}\n--- Bridge\n${bridge.log()}`,
        )
      }
      await new Promise((done) => setTimeout(done, 25))
    }
  }
  return {
    screen,
    until,
    /** A position in what Braid wrote, to read only what follows an action. */
    mark: (): number => output.length,
    since: (mark: number): string => output.slice(mark),
    write: (data: string) => child.write(data),
    /** A composer line, with Enter on its own so it is never read as part of a paste. */
    submit: async (line: string): Promise<void> => {
      child.write(line)
      await until(`the composer never showed ${line}`, () => screen().includes(line))
      await new Promise((done) => setTimeout(done, 250))
      child.write('\r')
    },
    /** Waits until Braid has written nothing for a moment. */
    settled: async (): Promise<void> => {
      for (let quiet = output.length; ; quiet = output.length) {
        await new Promise((done) => setTimeout(done, 400))
        if (output.length === quiet) return
      }
    },
    /** The client dies as a closed terminal window would take it. */
    kill: async (): Promise<void> => {
      if (!exited) child.kill('SIGKILL')
      await exit
      emulator.dispose()
    },
  }
}

/** A comma-separated subset of the runners, for a control that needs only one to fail. */
const selected = process.env.BRAID_TEST_TERMINAL_RUNNERS?.split(',')

for (const runner of RUNNERS.filter((entry) => selected?.includes(entry.harness) ?? true)) {
  test(`a ${runner.harness} terminal on a Local CLI Bridge connection is started, left, attached again, and attached from a new Braid`, {
    timeout: 240_000,
  }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), `braid-bridge-terminal-${runner.harness}-`))
    const recording = new Recording()
    const captureRoot = process.env.BRAID_TERMINAL_CAPTURE_ROOT
    const name = `80x24-bridge-terminal-${runner.harness}`
    let bridge: Bridge | undefined
    let braid: ReturnType<typeof startBraid> | undefined
    const capture = async (step: string): Promise<void> => {
      if (!captureRoot || braid === undefined) return
      await mkdir(captureRoot, { recursive: true })
      const frame = braid.screen().replace(/[ \t]+$/gmu, '')
      await writeFile(join(captureRoot, `${name}-${step}.txt`), `${frame}\n`)
    }
    try {
      const offered = await startBridge(root, runner)
      if ('unavailable' in offered) {
        // The Bridge runs Pi only under a filesystem jail it can enforce, and says so on a host
        // where it cannot. No other verdict may leave a runner out.
        assert.equal(runner.harness, 'pi', `the Bridge offers no runner: ${offered.unavailable}`)
        assert.match(offered.unavailable, /fs-jail/)
        t.skip(`the Bridge on this host offers no pi: ${offered.unavailable}`)
        return
      }
      bridge = offered
      const setup = await braidSetup(root, runner, bridge.endpoint)
      let own = startBraid(setup, recording, bridge)
      braid = own
      await own.until('Braid never showed its composer', () => COMPOSER.test(own.screen()))

      // /interactive: the runner's own terminal takes the screen, with the prompt as its opening.
      let from = own.mark()
      // Quotes and an apostrophe are part of the prompt, not shell syntax.
      await own.submit(`/interactive Say "hello", don't stop`)
      await own.until(`/interactive never showed the ${runner.harness} terminal`, () => {
        const shown = own.since(from)
        return (
          shown.includes(`${runner.harness} terminal ${COLUMNS}x${ROWS}`) &&
          shown.includes(`asked: Say "hello", don't stop`)
        )
      })
      own.write('first\r')
      await own.until('the terminal never answered a typed line', () =>
        own.since(from).includes('heard: first'),
      )
      await capture('1-started')

      // Ctrl+]: Braid takes the screen back and the runner keeps running.
      from = own.mark()
      own.write(DETACH)
      await own.until(
        'Ctrl+] never returned to Braid',
        () => own.since(from).includes(TOOK_SCREEN) && COMPOSER.test(own.screen()),
      )
      await own.settled()
      await capture('2-left')

      // /attach in the same Braid reaches the same runner.
      from = own.mark()
      await own.submit('/attach')
      await own.until('/attach never handed the screen to the terminal', () =>
        own.since(from).includes(GAVE_SCREEN),
      )
      await own.settled()
      own.write('second\r')
      await own.until('the attached terminal never answered', () =>
        own.since(from).includes('heard: second'),
      )
      from = own.mark()
      own.write(DETACH)
      await own.until(
        'the second Ctrl+] never returned to Braid',
        () => own.since(from).includes(TOOK_SCREEN) && COMPOSER.test(own.screen()),
      )
      await own.settled()

      // The client dies. A new Braid attaches to the runner that kept running.
      await own.kill()
      own = startBraid(setup, recording, bridge)
      braid = own
      await own.until('the new Braid never showed its composer', () => COMPOSER.test(own.screen()))
      await own.settled()
      from = own.mark()
      await own.submit('/attach')
      await own.until('/attach in a new Braid never handed the screen to the terminal', () =>
        own.since(from).includes(GAVE_SCREEN),
      )
      await own.settled()
      own.write('third\r')
      await own.until('the terminal never answered the new Braid', () =>
        own.since(from).includes('heard: third'),
      )
      await capture('3-attached-from-a-new-braid')

      // The runner leaves by itself. Braid takes the screen back and has no session left to attach.
      from = own.mark()
      own.write('quit\r')
      await own.until(
        'Braid never returned after the runner exited',
        () => own.since(from).includes(TOOK_SCREEN) && COMPOSER.test(own.screen()),
      )
      await own.settled()
      // What the runner said beside its terminal is in Braid's conversation: the Bridge read the
      // runner's own session record and Braid journaled it. Claude Code is the runner whose
      // record this stand-in keeps.
      if (runner.harness === 'claude-code') {
        await own.until('the session record never reached the conversation', () =>
          own.screen().includes('noted: third'),
        )
      }
      await capture('4-ended')
      // Braid ends the run a moment after it takes the screen back: it reads the session's usage
      // and closes the session first. Until then /attach answers that a terminal is still open.
      const ended = /No retained native session/u
      const open = /A native terminal is already open/u
      const closeDeadline = performance.now() + 60_000
      for (;;) {
        await own.submit('/attach')
        await own.until('/attach was never answered', () => {
          const shown = own.screen()
          return ended.test(shown) || open.test(shown)
        })
        if (ended.test(own.screen())) break
        assert.ok(
          performance.now() < closeDeadline,
          `Braid still offers the ended session\n${own.screen()}`,
        )
        own.write('\u001b')
        await own.until('the /attach answer never closed', () => !open.test(own.screen()))
        await new Promise((done) => setTimeout(done, 1_000))
      }
      assert.deepEqual(
        (await readFile(bridge.starts, 'utf8')).trim().split('\n'),
        [runner.harness],
        'one runner process served every attach',
      )
    } finally {
      if (captureRoot && braid !== undefined) {
        await mkdir(captureRoot, { recursive: true })
        await writeFile(join(captureRoot, `${name}.cast`), recording.cast(name))
      }
      await braid?.kill()
      await bridge?.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('a refused Bridge session explains the remedy in the terminal and persisted RPC state', {
  timeout: 120_000,
}, async () => {
  const runner = RUNNERS.find((candidate) => candidate.harness === 'claude-code')
  assert.ok(runner)
  const home = await createBraidRpcHome('refused-session')
  let bridge: Bridge | undefined
  let braid: ReturnType<typeof startBraid> | undefined
  let rpc: BraidRpcProcess | undefined
  try {
    const offered = await startBridge(home.root, runner)
    assert.ok(!('unavailable' in offered), JSON.stringify(offered))
    bridge = offered
    const options = {
      home,
      harness: runner.harness,
      model: runner.model,
      endpoint: bridge.endpoint,
      bearer: 'scripted-refusal',
    }
    rpc = await startBraidRpc(options)
    const opened = await rpc.request('new_conversation', {
      operationId: 'op-isolated-resume',
      params: { nativeSessionId: randomUUID() },
    })
    assert.equal(opened.type, 'ack', JSON.stringify(opened))
    const setup = rpc.terminalSetup
    await rpc.shutdown()

    const recording = new Recording()
    braid = startBraid(setup, recording, bridge)
    const terminal = braid
    await terminal.until('the composer', () => COMPOSER.test(terminal.screen()))
    await terminal.submit('Continue my session.')
    const reason =
      "Claude Code cannot resume this session on an isolated Bridge, so choose a connection that uses the runner's own configuration."
    const shown = () =>
      terminal
        .screen()
        .split('\n')
        .map((line) => line.trim())
        .join(' ')
        .replace(/\s+/gu, ' ')
    await terminal.until('the session refusal', () => shown().includes(reason))
    assert.doesNotMatch(shown(), /cli-bridge 403|provider returned no run record|"error":/iu)
    const captureRoot = process.env.BRAID_TERMINAL_CAPTURE_ROOT
    if (captureRoot) {
      await mkdir(captureRoot, { recursive: true })
      await writeFile(
        join(captureRoot, 'bridge-session-refusal.cast'),
        recording.cast('A Bridge session refusal'),
      )
    }
    await terminal.kill()
    braid = undefined
    rpc = await startBraidRpc(options)
    const { state } = await rpc.full()
    assert.equal(state.runs.at(-1)?.status, 'failed', JSON.stringify(state.runs))
    assert.ok(JSON.stringify(state.runs).includes(reason))
    assert.equal((await readFile(bridge.starts, 'utf8')).trim(), '')
    await rpc.shutdown()
  } finally {
    await braid?.kill()
    await rpc?.kill()
    await bridge?.close()
    await home.remove()
  }
})
