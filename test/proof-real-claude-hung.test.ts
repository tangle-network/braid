/**
 * Proof only, never on a branch: Braid's terminal over a real CLI Bridge process
 * (BRAID_TEST_BRIDGE_ENTRY, or the package Braid installs) and a real Claude Code (CLAUDE_BIN),
 * with a scripted model on loopback. The model never answers one message, so Claude Code hangs.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, openSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { resolveCliBridgeCommand } from '../src/adapters/connections/local-cli-bridge-process.js'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createDurableBraidApplication } from '../src/app/composition.js'
import { createProductionComposition } from '../src/app/production-composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { RandomIds } from '../src/ports/ids.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

const NOW = '2026-12-25T00:00:00.000Z'
const claude = process.env.CLAUDE_BIN ?? ''

// biome-ignore lint/suspicious/noExplicitAny: the scripted model reads whatever the runner sends.
type Block = Record<string, any>

function words(content: unknown): string {
  if (typeof content === 'string') return content
  return ((content as Block[] | undefined) ?? [])
    .map(
      (block) =>
        block.text ??
        (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')),
    )
    .join(' ')
}

/** The limits of 45 s, 5 minutes and an hour, shortened. */
const IDLE_MS = 500
const SILENCE_LIMIT_MS = 5_000
const HUNG_LIMIT_MS = 9_000

function withShortLimits(execution: ExecutionPort): ExecutionPort {
  return new Proxy(execution, {
    get(target, property) {
      if (property === 'hungLimitMs') return HUNG_LIMIT_MS
      if (property === 'streamIdleMs') return IDLE_MS
      if (property === 'silenceLimitMs') return SILENCE_LIMIT_MS
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** What the scripted model says to the last thing the person, a tool or the finished job said. */
function plan(body: Block): Block[] | 'never' {
  const messages = body.messages as Block[]
  const said = messages
    .slice(messages.findLastIndex((message) => message.role === 'assistant') + 1)
    .filter((message) => message.role === 'user')
    .map((message) => words(message.content))
    .join(' ')
  if (!(body.tools ?? []).some((tool: Block) => tool.name === 'Bash'))
    return [{ type: 'text', text: 'side' }]
  const next = /MESSAGE-NEXT/.test(said)
  if (/BUILD-DONE/.test(said) && !next) return [{ type: 'text', text: '[build done]' }]
  if (/MESSAGE-HANG/.test(said) && !next) return 'never'
  if (/MESSAGE-BUILD/.test(said) && !next)
    return [
      {
        type: 'tool_use',
        name: 'Bash',
        input: { command: 'sleep 20; echo BUILD-DONE', description: 'a build that prints nothing' },
      },
    ]
  // It repeats its own first answer when the session still holds it, so a lost memory shows.
  const remembers = JSON.stringify(messages).includes('the word is HERON')
  return [
    {
      type: 'text',
      text: next
        ? `[answer to MESSAGE-NEXT, ${remembers ? 'I told you the word HERON' : 'REMEMBERS NOTHING'}]`
        : 'the word is HERON',
    },
  ]
}

async function startModel() {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      if (!request.url?.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}')
        return
      }
      const body = JSON.parse(raw) as Block
      const blocks = plan(body)
      if (blocks === 'never') return
      const id = `msg_${Math.random().toString(36).slice(2)}`
      const usage = {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }
      const stop = blocks.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn'
      const base = { id, type: 'message', role: 'assistant', model: body.model }
      if (!body.stream) {
        const content = blocks.map((block) =>
          block.type === 'tool_use' ? { id: `toolu_${id}`, ...block } : block,
        )
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ...base, content, stop_reason: stop, stop_sequence: null, usage }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (type: string, data: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      send('message_start', {
        message: { ...base, content: [], stop_reason: null, stop_sequence: null, usage },
      })
      blocks.forEach((block, index) => {
        send('content_block_start', {
          index,
          content_block:
            block.type === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: `toolu_${id}_${index}`, name: block.name, input: {} },
        })
        send('content_block_delta', {
          index,
          delta:
            block.type === 'text'
              ? { type: 'text_delta', text: block.text }
              : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        })
        send('content_block_stop', { index })
      })
      send('message_delta', {
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: 5 },
      })
      send('message_stop', {})
      response.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, port: (server.address() as AddressInfo).port }
}

async function until(what: string, met: () => boolean, evidence: () => string, ms = 40_000) {
  const deadline = Date.now() + ms
  while (!met()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}\n${evidence()}`)
    await sleep(50)
  }
}

interface Lane {
  readonly app: BraidApplication
  readonly recording: FlowRecording
  readonly workspace: string
  screen(): string
  type(text: string): Promise<void>
  see(text: string): Promise<void>
  starts(): number
  note(line: string): void
}

async function withLane(flow: string, run: (lane: Lane) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-proof-background-')))
  const workspace = join(root, 'work')
  await mkdir(workspace, { mode: 0o700 })
  await mkdir(join(root, 'home'))
  const model = await startModel()
  const bin = join(root, 'claude')
  await writeFile(
    bin,
    `#!/bin/bash
case "$*" in *--version*) exec ${claude} "$@";; esac
alive=""
for pid in $(cut -d' ' -f1 "$PWD/starts.log" 2>/dev/null); do kill -0 "$pid" 2>/dev/null && alive="$alive $pid"; done
flags=$(printf '%s\\n' "$@" | tr '\\n' ' ' | grep -oE -- '--(resume|session-id|fork-session|continue|print|input-format)( [a-z0-9-]+)?' | tr '\\n' ' ')
echo "$$ alive=[$alive ] $flags" >> "$PWD/starts.log"
export HOME=${join(root, 'home')} ANTHROPIC_BASE_URL=http://127.0.0.1:${model.port} ANTHROPIC_API_KEY=dummy-local-only
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
exec ${claude} "$@" < <(tee "$PWD/stdin.$$")
`,
    { mode: 0o700 },
  )
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  const entry = process.env.BRAID_TEST_BRIDGE_ENTRY
  const command = entry
    ? { file: process.execPath, args: [entry] }
    : resolveCliBridgeCommand({ PATH: '' })
  assert.ok(command)
  const logPath = join(root, 'bridge.log')
  const log = openSync(logPath, 'a')
  const bridge = spawn(command.file, [...command.args], {
    cwd: root,
    stdio: ['ignore', log, log],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      TMPDIR: tmpdir(),
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_PORT: String(port),
      BRIDGE_BACKENDS: 'claude',
      BRIDGE_DATA_DIR: join(root, 'bridge-data'),
      BRIDGE_TRACE: 'off',
      BRIDGE_INTERACTION_POLICY: 'unattended-allow',
      CLAUDE_BIN: bin,
    },
  })
  closeSync(log)
  try {
    await withBridge(flow, workspace, logPath, `http://127.0.0.1:${port}`, run)
  } catch (error) {
    process.stdout.write(`${flow} FAILED ${(error as Error).stack}\n`)
    throw error
  } finally {
    const exited = once(bridge, 'exit')
    bridge.kill('SIGTERM')
    await Promise.race([exited, sleep(10_000).then(() => bridge.kill('SIGKILL'))])
    model.server.closeAllConnections()
    model.server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function withBridge(
  flow: string,
  workspace: string,
  logPath: string,
  endpoint: string,
  run: (lane: Lane) => Promise<void>,
): Promise<void> {
  const healthyBy = Date.now() + 30_000
  while (
    !(await fetch(`${endpoint}/health?ready=1`).then(
      (answer) => answer.ok,
      () => false,
    ))
  ) {
    if (Date.now() > healthyBy) throw new Error(readFileSync(logPath, 'utf8').slice(-3000))
    await sleep(100)
  }
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-proof'),
    kind: 'cli-bridge',
    name: 'Local CLI Bridge',
    endpoint,
    providerOptions: { transport: 'local' },
    createdAt: NOW,
    updatedAt: NOW,
    lastHealth: { status: 'unknown' },
  }
  const production = {
    profile: defineAgentProfile({
      name: 'Hung runner proof',
      harness: 'claude-code',
      model: { default: 'sonnet' },
    }),
    connections: [connection],
    connectionId: connection.id,
  }
  const composition = createProductionComposition({ ...production, workspaceRoot: workspace })
  const { app } = await createDurableBraidApplication({
    path: join(workspace, 'braid.db'),
    workspaceRoot: workspace,
    credentialStore: new MemoryCredentialStore(),
    production,
    execution: withShortLimits(composition.execution),
    ids: new RandomIds(),
  })
  app.initialize(workspace)
  await app.whenDurable()
  await app.configuration.selectConnection({
    connection,
    operation: {
      id: createOperationId('operation-select-proof-bridge'),
      kind: 'connection-change',
      requestDigest: canonicalDigest({ command: 'select_connection', connectionId: connection.id }),
      status: 'acknowledged',
      target: { kind: 'connection', id: connection.id },
      result: { connectionId: connection.id },
      createdAt: NOW,
      updatedAt: NOW,
      acknowledgedAt: NOW,
    },
  })
  await app.whenDurable()
  const recording = new FlowRecording(flow, process.env.PROOF_CAPTURE_ROOT, 100, 34)
  const { terminal } = recording
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-proof-${++operation}`,
  })
  const done = view.start()
  const screen = () => terminal.getViewport().join('\n')
  const t0 = Date.now()
  const note = (line: string) =>
    process.stdout.write(`${flow} ${((Date.now() - t0) / 1000).toFixed(2).padStart(6)} ${line}\n`)
  const evidence = () =>
    `${screen()}\n${JSON.stringify(
      app.state().runs.map(({ id, status, error, terminalReason, providerSessionId }) => ({
        id,
        status,
        error,
        terminalReason,
        providerSessionId,
      })),
    )}\n${readFileSync(logPath, 'utf8').slice(-2000)}`
  const starts = () => messagedProcesses(workspace).length
  try {
    await run({
      app,
      recording,
      workspace,
      screen,
      note,
      starts,
      type: async (text) => {
        terminal.sendInput(text)
        await until('the typed text', () => view.editor.getText() === text, screen)
        terminal.sendInput('\r')
        note(`>>> types ${text}`)
      },
      see: async (text) => {
        await until(
          `"${text}" on the screen`,
          () => screen().replace(/\s+/gu, ' ').includes(text),
          evidence,
        )
        note(`sees ${text}; runs ${app.state().runs.map((item) => item.status)}; starts ${starts()}`)
      },
    })
  } finally {
    if (starts() > 0) note(`starts:\n${readFileSync(join(workspace, 'starts.log'), 'utf8')}`)
    note(`bridge log:\n${readFileSync(logPath, 'utf8').slice(-1500)}`)
    view.stop()
    await done
    await Promise.race([app.close().catch(() => undefined), sleep(5_000)])
  }
}

/**
 * The Claude Code processes that got a message, in the order they started, each with the earlier
 * ones that still lived then. The Bridge also starts one to ask for the runner's slash commands;
 * that one gets no message and is left out.
 */
function messagedProcesses(workspace: string): { pid: string; alive: string[]; flags: string }[] {
  const read = (name: string) => {
    try {
      return readFileSync(join(workspace, name), 'utf8')
    } catch {
      return ''
    }
  }
  const all = [...read('starts.log').matchAll(/^(\d+) alive=\[([ \d]*)\] (.*)$/gmu)].map(
    ([, pid = '', alive = '', flags = '']) => ({ pid, alive: alive.split(' '), flags }),
  )
  const messaged = all.filter(({ pid }) => read(`stdin.${pid}`).includes('"type":"user"'))
  const pids = messaged.map(({ pid }) => pid)
  return messaged.map((item) => ({ ...item, alive: item.alive.filter((pid) => pids.includes(pid)) }))
}

async function firstTurn(lane: Lane): Promise<void> {
  await lane.type('MESSAGE-FIRST, please.')
  await lane.see('the word is HERON')
  await until(
    'the end of the first turn',
    () => lane.app.state().runs[0]?.status === 'completed',
    lane.screen,
  )
}

test('H: Claude Code hangs, the waiting message ends the run and goes on in the same session', {
  timeout: 120_000,
}, async () => {
  await withLane('proof-hung-runner', async (lane) => {
    await firstTurn(lane)
    const started = Date.now()
    await lane.type('MESSAGE-HANG, please.')
    await until('the hung turn', () => lane.app.state().runs.length === 2, lane.screen)
    await lane.type('MESSAGE-NEXT: go on.')
    await until('the waiting message', () => lane.app.state().queuedInputs.length === 1, lane.screen)
    await lane.see('has sent nothing')
    await lane.recording.frame('waits-behind-the-hung-runner')
    const hung = () => lane.app.state().runs[1]
    await until('the end of the hung run', () => hung()?.terminalAt !== undefined, lane.screen)
    lane.note(`the hung run is ${hung()?.status} after ${Date.now() - started} ms: ${hung()?.terminalReason}`)
    assert.ok(Date.now() - started >= HUNG_LIMIT_MS)
    assert.equal(hung()?.status, 'failed')
    assert.equal(hung()?.error, 'RUNNER_SILENT')
    await lane.see('[answer to MESSAGE-NEXT, I told you the word HERON]')
    await until(
      'the end of the next turn',
      () => lane.app.state().runs[2]?.status === 'completed',
      lane.screen,
    )
    await lane.recording.frame('stopped-and-gone-on')
    await lane.recording.finish('A message behind a runner that hangs, real Claude Code')
    const runs = lane.app.state().runs
    assert.equal(runs.length, 3)
    assert.equal(runs[1]?.providerSessionId, runs[0]?.providerSessionId)
    assert.equal(runs[2]?.providerSessionId, runs[0]?.providerSessionId)
    // The second process reopens the session, and the first one was gone when it started.
    const processes = messagedProcesses(lane.workspace)
    assert.equal(processes.length, 2, JSON.stringify(processes))
    assert.deepEqual(processes[1]?.alive, [], 'the second started while the first still lived')
    assert.match(processes[1]?.flags ?? '', /--resume/u)
  })
})

test('B: a silent build twice as long as the limit is not ended by the message that waits behind it', {
  timeout: 120_000,
}, async () => {
  await withLane('proof-silent-build', async (lane) => {
    await firstTurn(lane)
    await lane.type('MESSAGE-BUILD, please.')
    await until('the build turn', () => lane.app.state().runs.length === 2, lane.screen)
    await sleep(2_000)
    await lane.type('MESSAGE-NEXT: go on.')
    await lane.see('[build done]')
    await until(
      'the end of the build turn',
      () => lane.app.state().runs[1]?.terminalAt !== undefined,
      lane.screen,
    )
    assert.equal(lane.app.state().runs[1]?.status, 'completed')
    await lane.see('[answer to MESSAGE-NEXT, I told you the word HERON]')
    assert.equal(lane.starts(), 1, 'a second Claude Code process got a message')
  })
})
