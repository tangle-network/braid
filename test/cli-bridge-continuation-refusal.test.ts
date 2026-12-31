/**
 * A Claude Code conversation through the production composition, the published provider and the
 * CLI Bridge package Braid installs, started as its own process. The only stand-in is the `claude`
 * executable the Bridge runs: a stream-json program that answers each message and, when asked,
 * takes one more turn by itself after its first answer, outside any Bridge turn, as Claude Code
 * does when a background task ends after the cap the Bridge holds a turn open for. No model is
 * called. Every request Braid makes passes through a counting relay.
 *
 * A self-started turn moves the native session past the boundary the Bridge recorded, so the
 * Bridge refuses the next message (HTTP 409 `context_boundary_mismatch`). The refused operation is
 * never sent again: its run
 * ends failed with one line saying what happened, and the journal keeps the provider's answer on
 * the run's terminal event. When the Bridge admits continuing from the boundary it observed, the
 * session and its memory continue, so Braid sends the message once more as a new operation, ahead
 * of the queue. Otherwise the next message starts a fresh native session on the same branch, and
 * only the person sends it.
 *
 * The runner's own session outlives its process. After a turn the runner failed, as at a usage
 * limit, and after a Bridge restart, the next message goes on in the same session with its history.
 * A runner whose process dies during a turn is started again by the Bridge and finishes that turn. A turn whose outcome Braid lost says what to do, and
 * `/reconcile` opens the branch.
 */
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { resolveCliBridgeCommand } from '../src/adapters/connections/local-cli-bridge-process.js'
import { CLI_BRIDGE_OBSERVED_BOUNDARY_CONTINUATION } from '../src/adapters/runtime/cli-bridge-retained-run.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createBraidApplication } from '../src/app/composition.js'
import { MemoryJournal } from '../src/app/journal.js'
import { createProductionComposition } from '../src/app/production-composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import { runOutcomeDetail } from '../src/domain/provider-values.js'
import { FixedClock } from '../src/ports/clock.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { SequenceIds } from '../src/ports/ids.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

const AT = '2026-12-15T00:00:00.000Z'

const LIMIT = "You've hit your usage limit. Try again at 7:56 PM."

/** Claude Code's stream-json protocol, reduced to what the Bridge reads. */
function claudeStandIn(log: string): string {
  return String.raw`
const fs = require('node:fs')
const readline = require('node:readline')
if (process.argv.includes('--version')) {
  console.log('2.1.347 (Claude Code)')
  process.exit(0)
}
const log = ${JSON.stringify(log)}
const resumeFlag = process.argv.indexOf('--resume')
fs.appendFileSync(log, 'start ' + (resumeFlag === -1 ? 'new' : 'resume ' + process.argv[resumeFlag + 1]) + '\n')
const flag = process.argv.indexOf('--session-id')
const session = resumeFlag !== -1 ? process.argv[resumeFlag + 1]
  : flag === -1 ? '6f1c2a7e-0000-4000-8000-000000000001' : process.argv[flag + 1]
let counter = 0
const uuid = () => '6f1c2a7e-0000-4000-8000-' + String(++counter).padStart(12, '0')
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const init = () =>
  emit({ type: 'system', subtype: 'init', session_id: session, uuid: uuid(), model: 'claude-sonnet', permissionMode: 'default' })
// Claude Code streams its text and then sends the whole message; the Bridge shows the stream.
const stream = (text) => JSON.stringify({ type: 'stream_event', uuid: uuid(), session_id: session, parent_tool_use_id: null,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } }) + '\n'
const answer = (text) => {
  const assistantId = uuid()
  process.stdout.write(stream(text))
  emit({ type: 'assistant', uuid: assistantId, session_id: session, parent_tool_use_id: null,
    message: { id: 'msg-' + counter, role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text }] } })
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false,
    usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 })
  return assistantId
}
init()
let firstAnswer = true
let awaitingRead
let asked
let slow
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (awaitingRead && message.type === 'control_response' && message.response?.request_id === awaitingRead) {
    fs.writeFileSync(log + '.read.' + awaitingRead, '')
    awaitingRead = undefined
  }
  if (asked && message.type === 'control_response' && message.response?.request_id === asked.id) {
    // Claude Code repeats an answer it has read; the Bridge waits for that.
    emit({ type: 'control_response', response: { request_id: asked.id } })
    answer(message.response.response?.behavior === 'allow' ? 'The tests passed.' : 'I may not run it.')
    emit({ type: 'command_lifecycle', command_uuid: asked.command, state: 'completed' })
    asked = undefined
    return
  }
  if (message.type !== 'user') return
  const text = String(message.message.content[0].text)
  fs.appendFileSync(log, 'turn ' + JSON.stringify(text) + '\n')
  fs.appendFileSync(log, 'in ' + session + ' ' + JSON.stringify(process.argv.slice(2)) + '\n')
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  emit({ type: 'user', uuid: uuid(), session_id: session, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] } })
  if (text.startsWith('limited:')) {
    emit({ type: 'result', subtype: 'success', session_id: session, uuid: uuid(), is_error: true,
      result: ${JSON.stringify(LIMIT)}, usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0 })
    emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
    return
  }
  if (text.startsWith('exit:')) {
    // The process dies during the turn: it said something, but never sent the turn's result.
    const partial = JSON.stringify({ type: 'assistant', uuid: uuid(), session_id: session, parent_tool_use_id: null,
      message: { id: 'msg-' + counter, role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text: 'Working on it.' }] } })
    process.stdout.write(stream('Working on it.') + partial + '\n', () => process.exit(1))
    return
  }
  if (text.startsWith('ask:')) {
    asked = { id: 'ask-' + ++counter, command: message.uuid }
    emit({ type: 'control_request', request_id: asked.id,
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' } } })
    return
  }
  if (slow) {
    // A message read during a turn joins that turn, as Claude Code does at the next tool boundary.
    slow.texts.push(text)
    slow.commands.push(message.uuid)
    return
  }
  if (text.startsWith('slow:')) {
    slow = { texts: [], commands: [message.uuid] }
    const waiting = setInterval(() => {
      if (!fs.existsSync(log + '.release')) return
      clearInterval(waiting)
      const { texts, commands } = slow
      slow = undefined
      answer(['The slow work is done.', ...texts.map((said) => 'I was told: ' + said)].join(' '))
      for (const command of commands)
        emit({ type: 'command_lifecycle', command_uuid: command, state: 'completed' })
    }, 50)
    return
  }
  const assistantId = answer('Noted: heron.')
  if (firstAnswer) fs.writeFileSync(log + '.first.' + session, 'claude:' + session + ':' + assistantId)
  firstAnswer = false
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
})
// The fixture releases this session after the Bridge's first durable revision matches its reply.
const again = log + '.move.' + session
setInterval(() => {
  if (firstAnswer || !fs.existsSync(again)) return
  awaitingRead = fs.readFileSync(again, 'utf8')
  fs.rmSync(again)
  init()
  answer('The background check finished.')
  // The Bridge consumes stdout in order and replies to unsupported control requests.
  // Its response proves it observed the preceding assistant UUID before the test sends again.
  emit({ type: 'control_request', request_id: awaitingRead, request: { subtype: 'fixture_read_barrier' } })
}, 50).unref()
`
}

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

interface Relay {
  readonly endpoint: string
  readonly requests: { readonly method: string; readonly path: string }[]
  /** Runs `action` before the next message is forwarded to the Bridge. */
  beforeNextMessage(action: () => Promise<void>): void
  /** The next message reaches the Bridge, and its reply never reaches Braid. */
  loseNextReply(): void
  /** The next message reaches the Bridge, and its reply stays out while the connection is open. */
  withholdNextReply(): void
  /**
   * The next capability reads, or session creations, are answered as by a Bridge whose agent did
   * not pass its health check in time.
   */
  answerNotReady(requests: { capabilities: number; sessions: number }): void
  /** How many of those answers are still to come. */
  notReadyLeft(): number
  /** While unreachable, the relay drops every request, as a Bridge that stopped answering. */
  setReachable(reachable: boolean): void
  /** Drops every open connection too, so a run being watched is lost to Braid. */
  drop(): void
  close(): Promise<void>
}

/** A message reaches the Bridge as a turn, or as a native continuation. */
function isMessage(request: { readonly method?: string; readonly path?: string }): boolean {
  return (
    request.method === 'POST' &&
    /^\/v1\/sessions\/[^/?]+\/(?:turns|continue)(?:\?|$)/u.test(request.path ?? '')
  )
}

/**
 * Passes every request through to the Bridge and records its method and path. With
 * `hideObservedBoundaryContinuation` it answers the root document without
 * `capabilities.nativeContinuation`, as a Bridge that predates that admission does.
 */
async function startRelay(
  target: string,
  options: { readonly hideObservedBoundaryContinuation?: boolean } = {},
): Promise<Relay> {
  const upstream = new URL(target)
  const requests: { method: string; path: string }[] = []
  let held: (() => Promise<void>) | undefined
  let reply: 'lost' | 'withheld' | undefined
  const notReady = { capabilities: 0, sessions: 0 }
  let reachable = true
  const server: Server = createServer(async (incoming, outgoing) => {
    const request = { method: incoming.method ?? 'GET', path: incoming.url ?? '/' }
    requests.push(request)
    if (!reachable) {
      outgoing.destroy()
      return
    }
    if (held !== undefined && isMessage(request)) {
      const action = held
      held = undefined
      try {
        await action()
      } catch {
        outgoing.destroy()
        return
      }
    }
    const asked = request.path.startsWith('/v1/capabilities')
      ? 'capabilities'
      : request.method === 'POST' && request.path === '/v1/sessions'
        ? 'sessions'
        : undefined
    if (asked !== undefined && notReady[asked] > 0) {
      notReady[asked] -= 1
      outgoing.writeHead(503, { 'content-type': 'application/json' })
      outgoing.end(
        JSON.stringify({
          error: {
            message: 'backend "claude-code" is not ready: health probe timed out after 15000ms',
            type: 'backend_not_ready',
          },
        }),
      )
      return
    }
    const withheld = isMessage(request) ? reply : undefined
    if (withheld !== undefined) reply = undefined
    const forwarded = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port,
        method: incoming.method,
        path: incoming.url,
        headers: { ...incoming.headers, host: upstream.host },
      },
      (answer) => {
        if (withheld !== undefined) {
          answer.resume()
          if (withheld === 'lost') outgoing.destroy()
          return
        }
        if (options.hideObservedBoundaryContinuation === true && incoming.url === '/') {
          const chunks: Buffer[] = []
          answer.on('data', (chunk: Buffer) => chunks.push(chunk))
          answer.on('end', () => {
            const document = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (document?.capabilities !== undefined)
              delete document.capabilities.nativeContinuation
            outgoing.writeHead(answer.statusCode ?? 502, { 'content-type': 'application/json' })
            outgoing.end(JSON.stringify(document))
          })
          return
        }
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(outgoing)
      },
    )
    forwarded.on('error', () => outgoing.destroy())
    incoming.pipe(forwarded)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    setReachable(value) {
      reachable = value
    },
    drop() {
      reachable = false
      server.closeAllConnections()
    },
    beforeNextMessage(action) {
      held = action
    },
    loseNextReply() {
      reply = 'lost'
    },
    withholdNextReply() {
      reply = 'withheld'
    },
    answerNotReady(requests) {
      Object.assign(notReady, requests)
    },
    notReadyLeft: () => notReady.capabilities + notReady.sessions,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close')
    },
  }
}

async function startBridge(
  root: string,
  claudeBin: string,
  port?: number,
  unattended = false,
): Promise<{ endpoint: string; port: number; child: ChildProcess; log: () => string }> {
  // Another Bridge build answers the same tests when this names its entry script.
  const other = process.env.BRAID_TEST_BRIDGE_ENTRY
  const command = other
    ? { file: process.execPath, args: [other] }
    : resolveCliBridgeCommand({ PATH: '' })
  assert.ok(command !== undefined, 'the CLI Bridge package Braid depends on is installed')
  const listen = port ?? (await freePort())
  const logPath = join(root, 'bridge.log')
  if (!existsSync(logPath)) await writeFile(logPath, '')
  const log = openSync(logPath, 'a')
  const child = spawn(command.file, [...command.args], {
    cwd: root,
    stdio: ['ignore', log, log],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_PORT: String(listen),
      BRIDGE_BACKENDS: 'claude',
      BRIDGE_DATA_DIR: join(root, 'bridge-data'),
      BRIDGE_TRACE: 'off',
      CLAUDE_BIN: claudeBin,
      // As Fleet starts the Bridge of an agent nobody is watching.
      ...(unattended ? { BRIDGE_INTERACTION_POLICY: 'unattended-allow' } : {}),
    },
  })
  closeSync(log)
  const endpoint = `http://127.0.0.1:${listen}`
  const deadline = Date.now() + 30_000
  for (;;) {
    if (child.exitCode !== null) break
    try {
      const health = await fetch(`${endpoint}/health?ready=1`)
      if (health.ok)
        return { endpoint, port: listen, child, log: () => readFileSync(logPath, 'utf8') }
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  child.kill('SIGKILL')
  const said = readFileSync(logPath, 'utf8')
  if (port === undefined && said.includes('EADDRINUSE')) {
    // Another process on this host took the free port first.
    await writeFile(logPath, '')
    return startBridge(root, claudeBin, undefined, unattended)
  }
  throw new Error(`CLI Bridge did not become healthy: ${said.slice(-2000)}`)
}

/** The production execution with a shorter wait for the answer to a message. */
function withDispatchLimit(
  { execution }: { readonly execution: ExecutionPort },
  dispatchLimitMs: number,
): ExecutionPort {
  return new Proxy(execution, {
    get(target, property) {
      if (property === 'dispatchLimitMs') return dispatchLimitMs
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

async function bridgeApp(
  endpoint: string,
  workspace: string,
  restored?: MemoryJournal,
  dispatchLimitMs?: number,
  metadata?: Readonly<Record<string, string>>,
): Promise<{ readonly app: BraidApplication; readonly journal: MemoryJournal }> {
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-local-bridge'),
    kind: 'cli-bridge',
    name: 'local bridge',
    endpoint,
    providerOptions: { transport: 'local' },
    createdAt: AT,
    updatedAt: AT,
    lastHealth: { status: 'unknown' },
  }
  const clock = new FixedClock()
  const journal = restored ?? new MemoryJournal(clock)
  const production = {
    profile: defineAgentProfile({
      name: 'Claude Code',
      harness: 'claude-code',
      model: { default: 'sonnet' },
      ...(metadata === undefined ? {} : { metadata }),
    }),
    connections: [connection],
    connectionId: connection.id,
    connectionOptions: {},
  }
  const app = createBraidApplication({
    production,
    ...(dispatchLimitMs === undefined
      ? {}
      : { execution: withDispatchLimit(createProductionComposition(production), dispatchLimitMs) }),
    clock,
    ids: new SequenceIds(),
    journal,
    effectStorage: journal,
  })
  app.initialize(workspace)
  // A restarted application reads the selection from the journal.
  if (restored !== undefined) return { app, journal }
  await app.configuration.selectConnection({
    connection,
    operation: {
      id: createOperationId('operation-select-local-bridge'),
      kind: 'connection-change',
      requestDigest: canonicalDigest({ command: 'select_connection', connectionId: connection.id }),
      status: 'acknowledged',
      target: { kind: 'connection', id: connection.id },
      result: { connectionId: connection.id },
      createdAt: AT,
      updatedAt: AT,
      acknowledgedAt: AT,
    },
  })
  return { app, journal }
}

async function dispatchSend(app: BraidApplication, operationId: string, text: string) {
  const result = await createApplicationUiController(app).dispatch({
    type: 'send',
    operationId,
    text,
  })
  if (result.kind === 'accepted') {
    await result.completion
    // A journal that refused a write never settles its run, so waiting for idle would not end.
    assert.equal(app.storageFailure(), undefined, 'the journal took every event')
    await app.waitForIdle()
  }
  return result
}

async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function stopBridge(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  await exited
}

const FRESH_SESSION =
  'Send it again to continue in a new Claude Code session, which starts without this ' +
  "conversation's earlier turns, or start over with /new."

/** One conversation against its own Bridge process, relay and stand-in runner. */
async function conversation(
  options: {
    readonly hideObservedBoundaryContinuation?: boolean
    readonly unattended?: boolean
    readonly dispatchLimitMs?: number
    /** Profile metadata, which the journal masks. */
    readonly metadata?: Readonly<Record<string, string>>
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-continuation-refusal-')))
  const workspace = await realpath(await mkdtemp(join(root, 'workspace-')))
  const runnerLog = join(root, 'claude.log')
  const claudeBin = join(root, 'claude.cjs')
  await writeFile(claudeBin, `#!${process.execPath}\n${claudeStandIn(runnerLog)}`, { mode: 0o700 })
  let bridge = await startBridge(root, claudeBin, undefined, options.unattended)
  const relay = await startRelay(bridge.endpoint, {
    ...(options.hideObservedBoundaryContinuation === undefined
      ? {}
      : { hideObservedBoundaryContinuation: options.hideObservedBoundaryContinuation }),
  })
  const { dispatchLimitMs, metadata } = options
  const open = (restored?: MemoryJournal) =>
    bridgeApp(relay.endpoint, workspace, restored, dispatchLimitMs, metadata)
  let { app, journal } = await open()
  const runnerLines = () => (existsSync(runnerLog) ? readFileSync(runnerLog, 'utf8') : '')
  async function moveRunner(session: string): Promise<void> {
    const marker = runnerLog + '.move.' + session
    const readId = randomUUID()
    writeFileSync(marker + '.tmp', readId)
    renameSync(marker + '.tmp', marker)
    await until(
      () => existsSync(runnerLog + '.read.' + readId),
      'the Bridge reading the independent turn',
    )
  }
  return {
    get app() {
      return app
    },
    relay,
    /** Closes Braid and opens it again over the same journal. */
    async restartBraid() {
      await app.close()
      ;({ app } = await open(journal))
      await app.whenDurable()
      await app.waitForIdle()
    },
    /** The messages the runner received, in order. */
    runnerTurns: () =>
      runnerLines()
        .split('\n')
        .filter((line) => line.startsWith('turn '))
        .map((line) => JSON.parse(line.slice('turn '.length)) as string),
    messagesSince: (index: number) => relay.requests.slice(index).filter(isMessage),
    moveRunner,
    /** Lets the runner finish the message it holds. */
    releaseRunner: () => writeFileSync(runnerLog + '.release', ''),
    /** The native session and arguments of the process that received each message. */
    runnerSessions: () =>
      runnerLines()
        .split('\n')
        .filter((line) => line.startsWith('in '))
        .map((line) => line.slice('in '.length)),
    async moveRunnerPastCommittedTurn(providerSessionId: string | undefined) {
      assert.ok(providerSessionId)
      let nativeSession = ''
      await until(async () => {
        const response = await fetch(
          relay.endpoint + '/v1/sessions/' + encodeURIComponent(providerSessionId),
        )
        assert.equal(response.status, 200)
        const session = (await response.json()) as {
          status: string
          internal_session_id?: string
          context_boundary?: { boundary?: { revision?: string } } | null
        }
        if (session.status !== 'idle' || !session.internal_session_id) return false
        const first = runnerLog + '.first.' + session.internal_session_id
        if (
          !existsSync(first) ||
          session.context_boundary?.boundary?.revision !== readFileSync(first, 'utf8')
        )
          return false
        nativeSession = session.internal_session_id
        return true
      }, "the Bridge's committed first reply")
      await moveRunner(nativeSession)
    },
    async restartBridge() {
      await stopBridge(bridge.child)
      bridge = await startBridge(root, claudeBin, bridge.port)
    },
    evidence: () =>
      JSON.stringify({
        requests: relay.requests,
        runs: app.state().runs.map((run) => ({
          id: run.id,
          status: run.status,
          error: run.error,
          terminalReason: run.terminalReason,
          providerSessionId: run.providerSessionId,
          refusal: run.nativeContinuationRefusal,
          activity: run.activity.slice(-6),
        })),
        runner: runnerLines(),
        bridge: bridge.log().slice(-1500),
      }),
    async close() {
      try {
        await app.close()
      } finally {
        // An application that cannot close still leaves no server and no Bridge behind, which
        // would keep this process alive.
        await relay.close()
        await stopBridge(bridge.child)
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}

/** The refused run ended failed with its line, and the journal kept the provider's answer. */
function assertRefused(
  chat: Awaited<ReturnType<typeof conversation>>,
  runId: string,
  reason: string,
  refusal: { readonly status: string; readonly next: string },
): void {
  const run = chat.app.state().runs.find((candidate) => candidate.id === runId)
  assert.ok(run !== undefined, chat.evidence())
  assert.equal(run.status, 'failed', chat.evidence())
  assert.equal(run.error, 'NATIVE_CONTINUATION_REFUSED', chat.evidence())
  assert.equal(runOutcomeDetail(run), reason, chat.evidence())
  assert.doesNotMatch(JSON.stringify(run), /provider recovery failed/u)
  assert.ok(
    !run.activity.some((item) => item.type === 'lifecycle' && item.label === 'reconnecting'),
    `Braid did not reconnect; ${chat.evidence()}`,
  )
  const finished = chat.app
    .events()
    .map((envelope) => envelope.event)
    .filter((event) => event.kind === 'run.finished' && event.runId === runId)
  assert.equal(finished.length, 1, chat.evidence())
  const [event] = finished
  assert.ok(event?.kind === 'run.finished')
  assert.equal(event.nativeContinuationRefusal?.status, refusal.status, chat.evidence())
  assert.equal(event.nativeContinuationRefusal?.next, refusal.next, chat.evidence())
}

test('after the runner takes a turn outside Braid, the refused message is not sent again and the next one runs', {
  timeout: 180_000,
}, async () => {
  const chat = await conversation({ hideObservedBoundaryContinuation: true })
  try {
    const first = await dispatchSend(chat.app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', chat.evidence())
    const answered = chat.app.state().runs.at(-1)
    assert.equal(answered?.status, 'completed', chat.evidence())

    await chat.moveRunnerPastCommittedTurn(answered?.providerSessionId)

    assert.ok(
      chat.app.nativeContinuationRunId() !== undefined,
      `the next message continues natively; ${chat.evidence()}`,
    )
    const before = chat.relay.requests.length
    const refused = await dispatchSend(
      chat.app,
      'operation-recall',
      'what word did I ask you to keep?',
    )
    assert.equal(refused.kind, 'accepted', chat.evidence())
    const refusedRun = chat.app.state().runs.at(-1)
    assert.ok(refusedRun !== undefined)

    // The Bridge saw the message once, refused it, and the runner never received it.
    assert.equal(chat.messagesSince(before).length, 1, chat.evidence())
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron'], chat.evidence())
    assertRefused(
      chat,
      refusedRun.id,
      `Claude Code ran a turn on its own outside Braid after its last reply, so this message did not run. ${FRESH_SESSION}`,
      { status: 'boundary_mismatch', next: 'fresh-session' },
    )

    // Sending again runs the message in a fresh native session on the same branch.
    const again = await dispatchSend(
      chat.app,
      'operation-recall-again',
      'what word did I ask you to keep?',
    )
    assert.equal(again.kind, 'accepted', chat.evidence())
    const next = chat.app.state().runs.at(-1)
    assert.ok(next !== undefined && next.id !== refusedRun.id, chat.evidence())
    assert.equal(next.status, 'completed', chat.evidence())
    assert.equal(next.branchId, answered?.branchId, chat.evidence())
    assert.notEqual(next.providerSessionId, answered?.providerSessionId, chat.evidence())
    assert.deepEqual(
      chat.runnerTurns(),
      ['remember the word heron', 'what word did I ask you to keep?'],
      chat.evidence(),
    )
  } finally {
    await chat.close()
  }
})

test('after the Bridge restarts, the next message goes on in the same runner session', {
  timeout: 180_000,
}, async () => {
  const chat = await conversation()
  try {
    const first = await dispatchSend(chat.app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', chat.evidence())
    const answered = chat.app.state().runs.at(-1)
    assert.equal(answered?.status, 'completed', chat.evidence())

    await chat.restartBridge()

    const next = await dispatchSend(
      chat.app,
      'operation-recall',
      'what word did I ask you to keep?',
    )
    assert.equal(next.kind, 'accepted', chat.evidence())
    const recalled = chat.app.state().runs.at(-1)
    assert.equal(chat.app.state().runs.length, 2, chat.evidence())
    assert.equal(recalled?.status, 'completed', chat.evidence())
    assert.equal(recalled?.providerSessionId, answered?.providerSessionId, chat.evidence())
    assert.deepEqual(
      chat.runnerTurns(),
      ['remember the word heron', 'what word did I ask you to keep?'],
      chat.evidence(),
    )
    // A new runner process reopened the session that heard the first message.
    const [heard = '', reopened = ''] = chat.runnerSessions()
    const session = heard.split(' ')[0]
    assert.equal(reopened.split(' ')[0], session, chat.evidence())
    assert.ok(reopened.includes(JSON.stringify(['--resume', session]).slice(1, -1)), reopened)
  } finally {
    await chat.close()
  }
})

const OWN_TURN =
  'Claude Code ran a turn on its own outside Braid after its last reply, so this message did not run.'

/** A conversation with one completed turn, against a Bridge that admits the observed boundary. */
async function answeredConversation(options: Parameters<typeof conversation>[0] = {}) {
  const chat = await conversation(options)
  try {
    const root = (await fetch(`${chat.relay.endpoint}/`).then((response) => response.json())) as {
      readonly capabilities?: { readonly nativeContinuation?: unknown }
    }
    assert.equal(
      root.capabilities?.nativeContinuation,
      CLI_BRIDGE_OBSERVED_BOUNDARY_CONTINUATION,
      'the installed CLI Bridge advertises continuing from the boundary it observed',
    )
    const first = await dispatchSend(chat.app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', chat.evidence())
    const answered = chat.app.state().runs.at(-1)
    assert.ok(answered?.status === 'completed', chat.evidence())
    return { chat, answered }
  } catch (error) {
    await chat.close()
    throw error
  }
}

test('after the runner takes a turn outside Braid, Braid sends the message once more in the same session, ahead of the queue', {
  timeout: 180_000,
}, async () => {
  const { chat, answered } = await answeredConversation()
  // The person types in the terminal; a capture root keeps the screen and the recording.
  const flow = new FlowRecording(
    'continue-after-own-turn',
    process.env.BRAID_OWN_TURN_CAPTURE_ROOT,
    100,
    32,
  )
  let operations = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(chat.app),
    tui: new TuiMainScreen(flow.terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-typed-${++operations}`,
  })
  const viewing = view.start()
  try {
    await flow.terminal.waitForRender()
    await chat.moveRunnerPastCommittedTurn(answered.providerSessionId)
    // A second message is queued while the first is on its way to the Bridge.
    chat.relay.beforeNextMessage(async () => {
      const active = chat.app.state().runs.at(-1)
      assert.ok(active !== undefined)
      await chat.app.queueInput({
        operationId: 'operation-queued',
        text: 'and spell it backwards',
        runId: active.id,
      }).completion
    })
    flow.terminal.sendInput('what word did I ask you to keep?')
    flow.terminal.sendInput('\r')
    await until(
      () =>
        chat.app.state().runs.length === 4 &&
        chat.app.state().runs.every((run) => run.status !== 'streaming') &&
        chat.runnerTurns().length === 3,
      `the queued message; ${chat.evidence()}`,
    )
    await chat.app.waitForIdle()
    await flow.frame('sent-again')
    await flow.finish('After the runner took its own turn, Braid sends the message once more')

    // The runner got each message exactly once, in the order the person wrote them.
    const turns = [
      'remember the word heron',
      'what word did I ask you to keep?',
      'and spell it backwards',
    ]
    assert.deepEqual(chat.runnerTurns(), turns, chat.evidence())
    assert.equal(new Set(chat.runnerSessions()).size, 1, chat.runnerSessions().join('\n'))
    const [, refused, again, queued] = chat.app.state().runs
    assert.ok(refused !== undefined && again !== undefined && queued !== undefined)
    assertRefused(
      chat,
      refused.id,
      `${OWN_TURN} Braid is sending it again to continue from where Claude Code is now.`,
      { status: 'boundary_mismatch', next: 'continue-from-actual' },
    )
    // The journal keeps where the session was and where the provider observed it.
    const record = refused.nativeContinuationRefusal
    assert.equal(record?.expectedBoundary?.sessionId, answered.providerSessionId, chat.evidence())
    assert.equal(record?.actualBoundary?.sessionId, answered.providerSessionId, chat.evidence())
    assert.equal(record?.actualBoundary?.runId, record?.expectedBoundary?.runId, chat.evidence())
    assert.notDeepEqual(
      record?.actualBoundary?.boundary,
      record?.expectedBoundary?.boundary,
      chat.evidence(),
    )
    assert.notEqual(again.operationId, refused.operationId)
    assert.equal(again.status, 'completed', chat.evidence())
    assert.equal(again.conversationId, refused.conversationId)
    assert.equal(again.branchId, refused.branchId)
    assert.equal(again.providerSessionId, answered.providerSessionId, chat.evidence())
    assert.equal(queued.operationId, 'operation-queued', chat.evidence())
    assert.equal(queued.status, 'completed', chat.evidence())
    assert.equal(queued.providerSessionId, answered.providerSessionId, chat.evidence())
    // Neither a repeat of the operation nor a restart sends anything again.
    const settled = chat.relay.requests.length
    await dispatchSend(chat.app, refused.operationId, 'what word did I ask you to keep?')
    view.stop()
    await viewing
    await chat.restartBraid()
    assert.equal(chat.messagesSince(settled).length, 0, chat.evidence())
    assert.equal(chat.app.state().runs.length, 4, chat.evidence())
    assert.deepEqual(chat.runnerTurns(), turns, chat.evidence())
  } finally {
    view.stop()
    await viewing
    await chat.close()
  }
})

test('when the message Braid sends again is refused too, it stops and the person sends the next one', {
  timeout: 180_000,
}, async () => {
  const { chat, answered } = await answeredConversation()
  try {
    assert.ok(answered.harnessSessionId !== undefined, chat.evidence())
    const nativeSession = answered.harnessSessionId
    await chat.moveRunnerPastCommittedTurn(answered.providerSessionId)
    // The runner moves on again just before the message Braid sends itself reaches the Bridge.
    chat.relay.beforeNextMessage(async () => {
      chat.relay.beforeNextMessage(() => chat.moveRunner(nativeSession))
    })
    await dispatchSend(chat.app, 'operation-recall', 'what word did I ask you to keep?')

    assert.equal(chat.app.state().runs.length, 3, chat.evidence())
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron'], chat.evidence())
    const [, refused, refusedAgain] = chat.app.state().runs
    assert.ok(refused !== undefined && refusedAgain !== undefined)
    assertRefused(
      chat,
      refusedAgain.id,
      `${OWN_TURN} Send it again to continue from where Claude Code is now.`,
      { status: 'boundary_mismatch', next: 'continue-from-actual' },
    )
    assert.notDeepEqual(
      refusedAgain.nativeContinuationRefusal?.actualBoundary?.boundary,
      refused.nativeContinuationRefusal?.actualBoundary?.boundary,
      chat.evidence(),
    )

    // Sending again continues the same native session from the observed boundary.
    const before = chat.relay.requests.length
    await dispatchSend(chat.app, 'operation-recall-again', 'what word did I ask you to keep?')
    const next = chat.app.state().runs.at(-1)
    assert.equal(next?.status, 'completed', chat.evidence())
    assert.equal(next?.providerSessionId, answered.providerSessionId, chat.evidence())
    // The runtime admits a native continuation and then runs it: both requests name /continue.
    const sent = chat.messagesSince(before)
    assert.ok(
      sent.length > 0 && sent.every((request) => /\/continue(?:\?|$)/u.test(request.path)),
      chat.evidence(),
    )
    assert.deepEqual(
      chat.runnerTurns(),
      ['remember the word heron', 'what word did I ask you to keep?'],
      chat.evidence(),
    )
  } finally {
    await chat.close()
  }
})

test('when Braid cannot send the message again, the refused run says so and the queued message still runs', {
  timeout: 180_000,
}, async () => {
  const { chat, answered } = await answeredConversation()
  try {
    await chat.moveRunnerPastCommittedTurn(answered.providerSessionId)
    chat.relay.beforeNextMessage(async () => {
      const active = chat.app.state().runs.at(-1)
      assert.ok(active !== undefined)
      await chat.app.queueInput({
        operationId: 'operation-queued',
        text: 'and spell it backwards',
        runId: active.id,
      }).completion
    })
    // The Bridge stops answering once the refusal is recorded, and answers again once Braid
    // has said that it could not send.
    const unsubscribe = chat.app.subscribe(() => {
      const last = chat.app.events().at(-1)?.event
      if (last?.kind === 'run.finished' && last.nativeContinuationRefusal !== undefined)
        chat.relay.setReachable(false)
      if (last?.kind === 'run.warning' && last.code === 'NOT_SENT_AGAIN')
        chat.relay.setReachable(true)
    })
    await dispatchSend(chat.app, 'operation-recall', 'what word did I ask you to keep?')
    await until(
      () => chat.runnerTurns().length === 2 && chat.app.state().runs.at(-1)?.status === 'completed',
      `the queued message; ${chat.evidence()}`,
    )
    unsubscribe()
    await chat.app.waitForIdle()

    const [, refused, queued] = chat.app.state().runs
    assert.equal(chat.app.state().runs.length, 3, chat.evidence())
    assert.ok(refused !== undefined && queued !== undefined)
    const said = chat.app
      .state()
      .messages.filter((message) => message.runId === refused.id)
      .flatMap((message) => message.parts)
      .filter((part) => part.kind === 'warning')
    assert.equal(said.length, 1, chat.evidence())
    assert.match(said[0]?.text ?? '', /could not send this message again, so it has not run/u)
    // The queued message continued the same session from where the runner stood.
    assert.equal(queued.operationId, 'operation-queued', chat.evidence())
    assert.equal(queued.providerSessionId, answered.providerSessionId, chat.evidence())
    assert.equal(new Set(chat.runnerSessions()).size, 1, chat.runnerSessions().join('\n'))
    assert.deepEqual(chat.app.state().queuedInputs, [], chat.evidence())
    assert.deepEqual(
      chat.runnerTurns(),
      ['remember the word heron', 'and spell it backwards'],
      chat.evidence(),
    )
  } finally {
    await chat.close()
  }
})

/** The reply to a message is lost on its way; what the runner then does decides each case. */
const NEVER_REACHED = async (): Promise<void> => {
  throw new Error('the message never reaches the Bridge')
}

test('when the reply to a message is lost, Braid follows the turn the Bridge started, and the runner hears it once', {
  timeout: 180_000,
}, async () => {
  const { chat, answered } = await answeredConversation()
  try {
    chat.relay.loseNextReply()
    const sent = dispatchSend(chat.app, 'operation-slow', 'slow: spell it backwards')
    await until(
      () =>
        chat.runnerTurns().length === 2 && chat.app.state().runs.at(-1)?.controlRef !== undefined,
      'Braid holding the run the Bridge started',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    chat.releaseRunner()
    await sent

    assert.equal(chat.app.state().runs.length, 2, chat.evidence())
    const followed = chat.app.state().runs.at(-1)
    assert.equal(followed?.status, 'completed', chat.evidence())
    assert.equal(followed?.providerSessionId, answered.providerSessionId, chat.evidence())
    assert.deepEqual(
      chat.runnerTurns(),
      ['remember the word heron', 'slow: spell it backwards'],
      chat.evidence(),
    )
    assert.ok(
      !chat.relay.requests.some((request) => /\/continue(?:\?|$)/u.test(request.path)),
      `the ordinary turn was recovered as itself; ${chat.evidence()}`,
    )
  } finally {
    await chat.close()
  }
})

test('a message lost before the Bridge got it is sent again in the same session, once', {
  timeout: 180_000,
}, async () => {
  // The journal masks the profile's metadata and whatever follows `key:`, and the runner gets both.
  const { chat, answered } = await answeredConversation({ metadata: { team: 'heron' } })
  const text = 'what word did I ask you to keep? Answer with key: word'
  try {
    chat.relay.beforeNextMessage(async () => {
      // The agent's health check times out on the loaded host while Braid asks again, for the
      // capability document and then for the session itself. Before the first send it answered.
      chat.relay.answerNotReady({ capabilities: 2, sessions: 2 })
      await NEVER_REACHED()
    })
    await dispatchSend(chat.app, 'operation-recall', text)

    assert.equal(chat.app.state().runs.length, 2, chat.evidence())
    const recalled = chat.app.state().runs.at(-1)
    assert.equal(recalled?.status, 'completed', chat.evidence())
    assert.equal(recalled?.providerSessionId, answered.providerSessionId, chat.evidence())
    assert.notEqual(recalled?.receipt.requested.text, text, 'the journal keeps a masked copy')
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron', text], chat.evidence())
    assert.equal(new Set(chat.runnerSessions()).size, 1, chat.runnerSessions().join('\n'))
    assert.equal(chat.relay.notReadyLeft(), 0, `each answer was given; ${chat.evidence()}`)
  } finally {
    await chat.close()
  }
})

test('after a restart, a lost message that Braid keeps only masked is not sent, and its run says so', {
  timeout: 180_000,
}, async () => {
  const { chat } = await answeredConversation()
  try {
    chat.relay.beforeNextMessage(async () => {
      chat.relay.setReachable(false)
      await NEVER_REACHED()
    })
    await dispatchSend(chat.app, 'operation-recall', 'Answer with key: word')
    const lost = chat.app.state().runs.at(-1)
    assert.ok(lost?.status === 'unknown', chat.evidence())
    await chat.restartBraid()
    chat.relay.setReachable(true)

    const asked = chat.relay.requests.length
    await chat.app.reconnectRun({ operationId: 'operation-reconnect', runId: lost.id })
    await chat.app.waitForIdle()
    const refused = chat.app.state().runs.at(-1)
    assert.ok(refused?.id === lost.id, chat.evidence())
    assert.equal(refused.status, 'failed', chat.evidence())
    assert.match(
      runOutcomeDetail(refused) ?? '',
      /never reached the runner\. .+ Send it again yourself\./u,
      chat.evidence(),
    )
    assert.equal(chat.messagesSince(asked).length, 0, chat.evidence())
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron'], chat.evidence())
  } finally {
    await chat.close()
  }
})

test('when the connection stays open and never answers a message, Braid follows the turn the Bridge started', {
  timeout: 180_000,
}, async () => {
  const { chat } = await answeredConversation({ dispatchLimitMs: 5_000 })
  try {
    chat.relay.withholdNextReply()
    const sent = dispatchSend(chat.app, 'operation-slow', 'slow: spell it backwards')
    await until(
      () => chat.app.state().runs.at(-1)?.controlRef !== undefined,
      'Braid holding the run the Bridge started',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    chat.releaseRunner()
    await sent

    assert.equal(chat.app.state().runs.length, 2, chat.evidence())
    assert.equal(chat.app.state().runs.at(-1)?.status, 'completed', chat.evidence())
    assert.deepEqual(
      chat.runnerTurns(),
      ['remember the word heron', 'slow: spell it backwards'],
      chat.evidence(),
    )
  } finally {
    await chat.close()
  }
})

test('a message cancelled while Braid sends it again is stopped, and never runs after that', {
  timeout: 180_000,
}, async () => {
  const { chat } = await answeredConversation()
  try {
    let cancelled: Promise<unknown> | undefined
    const cancelRequested = () =>
      chat.app.events().some(({ event }) => event.kind === 'run.cancel.requested')
    chat.relay.beforeNextMessage(async () => {
      chat.relay.beforeNextMessage(async () => {
        // The second attempt is on its way to the Bridge when the person cancels.
        const run = chat.app.state().runs.at(-1)
        assert.ok(run)
        cancelled = createApplicationUiController(chat.app).dispatch({
          type: 'cancel-run',
          operationId: 'operation-cancel',
          runId: run.id,
        })
        await until(cancelRequested, 'the cancel')
      })
      await NEVER_REACHED()
    })
    await dispatchSend(chat.app, 'operation-slow', 'slow: spell it backwards')
    await cancelled
    // A person's cancel ends the run as aborted; a status read that comes first says cancelled.
    const stoppedStatuses = ['aborted', 'cancelled']
    await until(
      () => stoppedStatuses.includes(chat.app.state().runs.at(-1)?.status ?? 'no run'),
      'the stop',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    // Released now, a runner that still held the message would answer it.
    chat.releaseRunner()
    // This connection continues no branch whose last turn was stopped, so the person starts anew.
    const opened = await createApplicationUiController(chat.app).dispatch({
      type: 'run-command',
      operationId: 'operation-new',
      command: 'new',
      args: [],
    })
    assert.equal(opened.kind, 'accepted', JSON.stringify(opened))
    const sent = await dispatchSend(chat.app, 'operation-next', 'what word did I ask you to keep?')
    assert.equal(sent.kind, 'accepted', JSON.stringify(sent))
    const [, stopped, next] = chat.app.state().runs
    assert.ok(stoppedStatuses.includes(stopped?.status ?? 'no run'), chat.evidence())
    assert.equal(next?.status, 'completed', chat.evidence())
    // The stop can overtake the message on its way to the runner; it never gets there twice.
    const heard = chat.runnerTurns()
    assert.ok(heard.filter((turn) => turn.startsWith('slow:')).length <= 1, chat.evidence())
    assert.equal(heard.at(-1), 'what word did I ask you to keep?', chat.evidence())
    assert.doesNotMatch(JSON.stringify(chat.app.state().messages), /The slow work is done/u)
  } finally {
    await chat.close()
  }
})

test('/reconcile of a lost message only asks, and /reconnect finds that the runner moved on, and the message runs in the same session', {
  timeout: 240_000,
}, async () => {
  const { chat, answered } = await answeredConversation()
  // The journal masks what follows `key:`, and the runner gets the message as the person wrote it.
  const text = 'what word did I ask you to keep? Answer with key: word'
  try {
    assert.ok(answered.harnessSessionId !== undefined, chat.evidence())
    const nativeSession = answered.harnessSessionId
    chat.relay.beforeNextMessage(async () => {
      chat.relay.setReachable(false)
      await NEVER_REACHED()
    })
    await dispatchSend(chat.app, 'operation-recall', text)
    const lost = chat.app.state().runs.at(-1)
    assert.ok(lost?.status === 'unknown', chat.evidence())

    // Its line says that Braid does not send the message again, so asking how it ended does not.
    chat.relay.setReachable(true)
    const asked = chat.relay.requests.length
    await chat.app.reconcileRun({ operationId: 'operation-reconcile', runId: lost.id })
    await chat.app.waitForIdle()
    assert.equal(chat.app.state().runs.at(-1)?.status, 'unknown', chat.evidence())
    assert.ok(chat.relay.requests.length > asked, 'the Bridge was asked')
    assert.equal(chat.messagesSince(asked).length, 0, chat.evidence())

    // The runner takes a turn by itself while nobody watches, as when its background job ends.
    await chat.moveRunnerPastCommittedTurn(answered.providerSessionId)
    const attached = await createApplicationUiController(chat.app).dispatch({
      type: 'run-command',
      operationId: 'operation-reconnect',
      command: 'reconnect',
      args: [lost.id],
    })
    assert.equal(attached.kind, 'accepted', `${JSON.stringify(attached)}; ${chat.evidence()}`)
    await until(
      () =>
        chat.app.state().runs.length === 3 && chat.app.state().runs.at(-1)?.status === 'completed',
      'the message sent again',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    await chat.app.waitForIdle()

    const [, refused, again] = chat.app.state().runs
    assert.equal(refused?.id, lost.id)
    assert.equal(
      refused === undefined ? undefined : runOutcomeDetail(refused),
      `${OWN_TURN} Braid is sending it again to continue from where Claude Code is now.`,
      chat.evidence(),
    )
    assert.equal(again?.providerSessionId, answered.providerSessionId, chat.evidence())
    // A continued run does not report its native session, so the runner says which one it was.
    assert.deepEqual(
      chat.runnerSessions().map((line) => line.split(' ')[0]),
      [nativeSession, nativeSession],
      chat.evidence(),
    )
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron', text], chat.evidence())
    // A restart sends nothing more: the refused run had already ended.
    const settled = chat.relay.requests.length
    await chat.restartBraid()
    assert.equal(chat.messagesSince(settled).length, 0, chat.evidence())
  } finally {
    await chat.close()
  }
})

test('a message steered into a running Claude Code turn changes that turn, through the installed Bridge', {
  timeout: 180_000,
}, async () => {
  const { chat } = await answeredConversation()
  try {
    const sent = dispatchSend(chat.app, 'operation-slow', 'slow: spell it backwards')
    await until(
      // The runner says nothing yet, so the run is still `starting` on the screen.
      () =>
        chat.runnerTurns().length === 2 && chat.app.state().runs.at(-1)?.controlRef !== undefined,
      'the running turn',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    const controller = createApplicationUiController(chat.app)
    assert.equal(
      controller.view().capabilities['run.steer']?.available,
      true,
      `the Bridge's own document offers steering; ${chat.evidence()}`,
    )
    const steered = await controller.dispatch({
      type: 'steer',
      operationId: 'operation-steer',
      text: 'use capital letters',
    })
    assert.equal(steered.kind, 'accepted', `${JSON.stringify(steered)}; ${chat.evidence()}`)
    assert.equal(chat.runnerTurns().at(-1), 'use capital letters', chat.evidence())
    chat.releaseRunner()
    await sent

    // One turn took the guidance: no second run began, and its answer shows what it was told.
    assert.equal(chat.app.state().runs.length, 2, chat.evidence())
    assert.equal(chat.app.state().runs.at(-1)?.status, 'completed', chat.evidence())
    assert.match(
      chat.app.state().messages.at(-1)?.text ?? '',
      /I was told: use capital letters/u,
      chat.evidence(),
    )
  } finally {
    await chat.close()
  }
})

/** The person's own terminal over a conversation; a capture root keeps its screens. */
function terminalFor(chat: Awaited<ReturnType<typeof conversation>>, name: string) {
  const flow = new FlowRecording(name, process.env.BRAID_OWN_TURN_CAPTURE_ROOT, 100, 40)
  let operations = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(chat.app),
    tui: new TuiMainScreen(flow.terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-${name}-${++operations}`,
  })
  const viewing = view.start()
  return {
    flow,
    type(text: string) {
      flow.terminal.sendInput(text)
      flow.terminal.sendInput('\r')
    },
    /** The screen as one line of words, so a wrapped sentence still reads as one. */
    async screen() {
      await flow.terminal.waitForRender()
      return flow.terminal.getViewport().join(' ').replaceAll(/\s+/gu, ' ')
    },
    async close() {
      view.stop()
      await viewing
    },
  }
}

for (const failure of [
  {
    name: 'a turn failed at a usage limit',
    capture: 'after-usage-limit',
    message: 'limited: spell it backwards',
    says: /hit your usage limit/u,
    processes: 1,
  },
])
  test(`after ${failure.name}, the next message goes on in the same session`, {
    timeout: 180_000,
  }, async () => {
    const { chat, answered } = await answeredConversation()
    const terminal = terminalFor(chat, failure.capture)
    try {
      terminal.type(failure.message)
      await until(() => chat.app.state().runs.at(-1)?.status === 'failed', 'the failed turn').catch(
        (error: unknown) => {
          throw new Error(`${String(error)}; ${chat.evidence()}`)
        },
      )
      await chat.app.waitForIdle()
      const failed = chat.app.state().runs.at(-1)
      assert.ok(failed !== undefined && failed.id !== answered.id, chat.evidence())
      assert.match(runOutcomeDetail(failed) ?? '', failure.says, chat.evidence())
      assert.equal(failed.nativeContinuationRefusal, undefined, chat.evidence())

      // The branch stays open: the person can type the next message.
      const send = createApplicationUiController(chat.app).view().capabilities['run.send']
      assert.equal(send?.available, true, `${JSON.stringify(send)} ${chat.evidence()}`)
      await terminal.flow.frame('failed')

      terminal.type('what word did I ask you to keep?')
      await until(
        () =>
          chat.app.state().runs.length === 3 &&
          chat.app.state().runs.at(-1)?.status === 'completed',
        `the message after the failed turn; ${JSON.stringify(send)}`,
      ).catch((error: unknown) => {
        throw new Error(`${String(error)}; ${chat.evidence()}`)
      })
      await chat.app.waitForIdle()
      const next = chat.app.state().runs.at(-1)
      assert.equal(next?.branchId, failed.branchId, chat.evidence())
      assert.equal(chat.app.state().runs[1]?.status, 'failed', chat.evidence())
      // The failed message is not sent again.
      assert.deepEqual(
        chat.runnerTurns(),
        ['remember the word heron', failure.message, 'what word did I ask you to keep?'],
        chat.evidence(),
      )
      assert.equal(next?.providerSessionId, failed.providerSessionId, chat.evidence())
      const heardBy = chat.runnerSessions()
      assert.equal(new Set(heardBy.map((line) => line.split(' ')[0])).size, 1, heardBy.join('\n'))
      assert.equal(new Set(heardBy).size, failure.processes, heardBy.join('\n'))
      const screen = await terminal.screen()
      await terminal.flow.frame('next-message')
      await terminal.flow.finish(`After ${failure.name} the next message goes on`)
      assert.doesNotMatch(screen, /starts without this conversation's earlier turns/u)
    } finally {
      await terminal.close()
      await chat.close()
    }
  })

test('a runner that dies while it answers is started again and finishes the turn by itself', {
  timeout: 180_000,
}, async () => {
  const { chat, answered } = await answeredConversation()
  const terminal = terminalFor(chat, 'runner-died')
  try {
    terminal.type('exit: spell it backwards')
    await until(
      () =>
        chat.app.state().runs.length === 2 && chat.app.state().runs.at(-1)?.status === 'completed',
      'the turn whose runner died',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    await chat.app.waitForIdle()
    const finished = chat.app.state().runs.at(-1)
    assert.equal(finished?.providerSessionId, answered.providerSessionId, chat.evidence())
    const screen = await terminal.screen()
    await terminal.flow.frame('finished')
    await terminal.flow.finish('A runner that dies while it answers starts again and finishes')
    // The person sent one message; they read what was said before, what happened, and the rest.
    assert.match(screen, /Working on it\./u)
    assert.match(screen, /stopped unexpectedly and was started again/u)
    assert.match(screen, /Noted: heron\./u)
    const turns = chat.runnerTurns()
    assert.deepEqual(
      turns.slice(0, 2),
      ['remember the word heron', 'exit: spell it backwards'],
      chat.evidence(),
    )
    assert.equal(turns.length, 3, chat.evidence())
    assert.match(turns[2] ?? '', /^Your process stopped unexpectedly/u)
    const heardBy = chat.runnerSessions()
    assert.equal(new Set(heardBy.map((line) => line.split(' ')[0])).size, 1, heardBy.join('\n'))
    assert.equal(new Set(heardBy).size, 2, heardBy.join('\n'))
  } finally {
    await terminal.close()
    await chat.close()
  }
})

test('an approval the owner already gave stays off the screen and in the record', {
  timeout: 180_000,
}, async () => {
  const chat = await conversation({ unattended: true })
  const terminal = terminalFor(chat, 'answered-by-policy')
  try {
    terminal.type('ask: run the tests')
    await until(() => chat.app.state().runs.at(-1)?.status === 'completed', 'the turn').catch(
      (error: unknown) => {
        throw new Error(`${String(error)}; ${chat.evidence()}`)
      },
    )
    await chat.app.waitForIdle()
    const screen = await terminal.screen()
    await terminal.flow.frame('answered')
    await terminal.flow.finish('An approval given beforehand does not interrupt the answer')
    assert.match(screen, /The tests passed\./u)
    assert.doesNotMatch(screen, /warning|interaction_policy/iu, screen)
    const labels =
      chat.app
        .state()
        .runs.at(-1)
        ?.activity.map((item) => item.label) ?? []
    assert.ok(labels.includes('INTERACTION_ANSWERED_BY_POLICY'), labels.join(', '))
  } finally {
    await terminal.close()
    await chat.close()
  }
})

test('after Braid loses a run, the person is told what to do and /reconcile opens the branch again', {
  timeout: 180_000,
}, async () => {
  const { chat, answered } = await answeredConversation()
  const terminal = terminalFor(chat, 'lost-run')
  try {
    terminal.type('slow: spell it backwards')
    await until(() => chat.runnerTurns().length === 2, 'the runner receiving the slow message')
    chat.relay.drop()
    await until(
      () => chat.app.state().runs.at(-1)?.status === 'unknown',
      'Braid giving up on the lost run',
      90_000,
    )
    await chat.app.waitForIdle()
    const lost = chat.app.state().runs.at(-1)
    assert.ok(lost !== undefined && lost.id !== answered.id, chat.evidence())
    // The line says what happened, whether the work is safe, and what to do next.
    const screen = await terminal.screen()
    await terminal.flow.frame('outcome-unknown')
    assert.match(screen, /outcome unverified: /u)
    assert.match(screen, /can't tell whether this turn finished, and does not send it again/u)
    assert.match(
      screen,
      /\/reconcile asks the connection how it ended; \/new starts a new conversation/u,
    )
    assert.match(chat.app.sendRefusal() ?? '', /\/reconcile/u, chat.evidence())

    // The runner is still working when the Bridge answers again. Asked once, Braid follows the run to its end.
    const asked = chat.relay.requests.length
    chat.relay.setReachable(true)
    terminal.type('/reconcile')
    await until(
      () =>
        chat.relay.requests
          .slice(asked)
          .some((request) => request.path.startsWith(`/v1/runs/${lost.id}/events`)),
      'Braid following the run again',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    chat.releaseRunner()
    await until(
      () => chat.app.state().runs.at(-1)?.status === 'completed',
      'the reconciled run',
    ).catch(async (error: unknown) => {
      const answer = await fetch(`${chat.relay.endpoint}/v1/runs/${lost.id}`)
        .then((response) => response.text())
        .catch(String)
      throw new Error(`${String(error)}; the Bridge answers ${answer}; ${chat.evidence()}`)
    })
    assert.equal(chat.app.sendRefusal(), undefined, chat.evidence())
    await terminal.flow.frame('reconciled')

    terminal.type('what word did I ask you to keep?')
    await until(
      () =>
        chat.app.state().runs.length === 3 && chat.app.state().runs.at(-1)?.status === 'completed',
      'the message after the reconciled run',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; ${chat.evidence()}`)
    })
    assert.deepEqual(
      chat.runnerTurns(),
      ['remember the word heron', 'slow: spell it backwards', 'what word did I ask you to keep?'],
      chat.evidence(),
    )
    await terminal.flow.finish('A lost run says what to do, and /reconcile settles it')
  } finally {
    await terminal.close()
    await chat.close()
  }
})
