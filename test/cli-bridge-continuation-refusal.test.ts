/**
 * A Claude Code conversation through the production composition, the published provider and the
 * CLI Bridge package Braid installs, started as its own process. The only stand-in is the `claude`
 * executable the Bridge runs: a stream-json program that answers each message and, when asked,
 * takes one more turn by itself after its first answer, outside any Bridge turn, as Claude Code
 * does when a background task ends after the cap the Bridge holds a turn open for. No model is
 * called. Every request Braid makes passes through a counting relay.
 *
 * A self-started turn moves the native session past the boundary the Bridge recorded, so the
 * Bridge refuses the next message (HTTP 409 `context_boundary_mismatch`); a Bridge restart loses
 * the session (HTTP 404 `unknown_session`). Braid never sends the refused message again: the run
 * ends failed with one line saying what happened and what sending again does, the journal keeps
 * the provider's answer on the run's terminal event, and the person's next message runs. A Bridge
 * that does not advertise continuing from the boundary it observed gets a fresh native session on
 * the same branch.
 */
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { resolveCliBridgeCommand } from '../src/adapters/connections/local-cli-bridge-process.js'
import { CLI_BRIDGE_OBSERVED_BOUNDARY_CONTINUATION } from '../src/adapters/runtime/cli-bridge-retained-run.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createBraidApplication } from '../src/app/composition.js'
import { MemoryJournal } from '../src/app/journal.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import { runOutcomeDetail } from '../src/domain/provider-values.js'
import { FixedClock } from '../src/ports/clock.js'
import { SequenceIds } from '../src/ports/ids.js'

const AT = '2026-12-15T00:00:00.000Z'

/** Claude Code's stream-json protocol, reduced to what the Bridge reads. */
function claudeStandIn(log: string, selfStart: boolean): string {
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
const session = flag === -1 ? '6f1c2a7e-0000-4000-8000-000000000001' : process.argv[flag + 1]
let counter = 0
const uuid = () => '6f1c2a7e-0000-4000-8000-' + String(++counter).padStart(12, '0')
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const init = () =>
  emit({ type: 'system', subtype: 'init', session_id: session, uuid: uuid(), model: 'claude-sonnet', permissionMode: 'default' })
const answer = (text) => {
  emit({ type: 'assistant', uuid: uuid(), session_id: session, parent_tool_use_id: null,
    message: { id: 'msg-' + counter, role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text }] } })
  emit({ type: 'result', subtype: 'success', session_id: session, result: text, is_error: false,
    usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 })
}
init()
let turns = 0
readline.createInterface({ input: process.stdin }).on('line', (raw) => {
  const message = JSON.parse(raw)
  if (message.type !== 'user') return
  turns += 1
  const text = String(message.message.content[0].text)
  fs.appendFileSync(log, 'turn ' + JSON.stringify(text) + '\n')
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'queued' })
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'started' })
  emit({ type: 'user', uuid: uuid(), session_id: session, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] } })
  answer('Noted: heron.')
  emit({ type: 'command_lifecycle', command_uuid: message.uuid, state: 'completed' })
  if (turns !== 1 || !${JSON.stringify(selfStart)}) return
  // The turn Claude Code takes by itself when a background task ends after the caller's turn.
  setTimeout(selfStartedTurn, 300)
})
function selfStartedTurn() {
  init()
  answer('The background check finished.')
  fs.appendFileSync(log, 'self-started turn\n')
}
// The test asks this session's runner for another turn of its own by creating this file.
const again = log + '.move.' + session
setInterval(() => {
  if (!fs.existsSync(again)) return
  fs.rmSync(again)
  selfStartedTurn()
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
  close(): Promise<void>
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
  const server: Server = createServer((incoming, outgoing) => {
    requests.push({ method: incoming.method ?? 'GET', path: incoming.url ?? '/' })
    const forwarded = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port,
        method: incoming.method,
        path: incoming.url,
        headers: { ...incoming.headers, host: upstream.host },
      },
      (answer) => {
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
): Promise<{ endpoint: string; port: number; child: ChildProcess; log: () => string }> {
  const command = resolveCliBridgeCommand({ PATH: '' })
  assert.equal(command?.source, 'package', 'the CLI Bridge package Braid depends on is installed')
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
  throw new Error(
    `CLI Bridge did not become healthy: ${readFileSync(logPath, 'utf8').slice(-2000)}`,
  )
}

async function bridgeApp(endpoint: string, workspace: string): Promise<BraidApplication> {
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
  const journal = new MemoryJournal(clock)
  const app = createBraidApplication({
    production: {
      profile: defineAgentProfile({
        name: 'Claude Code',
        harness: 'claude-code',
        model: { default: 'sonnet' },
      }),
      connections: [connection],
      connectionId: connection.id,
      connectionOptions: {},
    },
    clock,
    ids: new SequenceIds(),
    journal,
    effectStorage: journal,
  })
  app.initialize(workspace)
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
  return app
}

async function dispatchSend(app: BraidApplication, operationId: string, text: string) {
  const result = await createApplicationUiController(app).dispatch({
    type: 'send',
    operationId,
    text,
  })
  if (result.kind === 'accepted') {
    await result.completion
    await app.waitForIdle()
  }
  return result
}

async function until(condition: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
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
async function conversation(options: {
  readonly selfStart: boolean
  readonly hideObservedBoundaryContinuation?: boolean
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-continuation-refusal-')))
  const workspace = await realpath(await mkdtemp(join(root, 'workspace-')))
  const runnerLog = join(root, 'claude.log')
  const claudeBin = join(root, 'claude.cjs')
  await writeFile(
    claudeBin,
    `#!${process.execPath}\n${claudeStandIn(runnerLog, options.selfStart)}`,
    { mode: 0o700 },
  )
  let bridge = await startBridge(root, claudeBin)
  const relay = await startRelay(bridge.endpoint, {
    ...(options.hideObservedBoundaryContinuation === undefined
      ? {}
      : { hideObservedBoundaryContinuation: options.hideObservedBoundaryContinuation }),
  })
  const app = await bridgeApp(relay.endpoint, workspace)
  const runnerLines = () => (existsSync(runnerLog) ? readFileSync(runnerLog, 'utf8') : '')
  return {
    app,
    relay,
    runnerLines,
    /** The messages the runner received, in order. */
    runnerTurns: () =>
      runnerLines()
        .split('\n')
        .filter((line) => line.startsWith('turn '))
        .map((line) => JSON.parse(line.slice('turn '.length)) as string),
    /** A message reaches the Bridge as a turn, or as a native continuation. */
    messagesSince: (index: number) =>
      relay.requests
        .slice(index)
        .filter(
          (request) =>
            request.method === 'POST' &&
            /^\/v1\/sessions\/[^/?]+\/(?:turns|continue)(?:\?|$)/u.test(request.path),
        ),
    /** The runner of the native session `session` takes another turn of its own, outside Braid. */
    moveRunnerAgain: (session: string) => writeFileSync(`${runnerLog}.move.${session}`, ''),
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
      await app.close()
      await relay.close()
      await stopBridge(bridge.child)
      await rm(root, { recursive: true, force: true })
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
  const chat = await conversation({ selfStart: true, hideObservedBoundaryContinuation: true })
  try {
    const first = await dispatchSend(chat.app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', chat.evidence())
    const answered = chat.app.state().runs.at(-1)
    assert.equal(answered?.status, 'completed', chat.evidence())

    // Claude takes its own turn after the reply; give the Bridge a moment to read its output.
    await until(() => chat.runnerLines().includes('self-started turn'), 'the self-started turn')
    await new Promise((resolve) => setTimeout(resolve, 500))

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

test('after the Bridge loses the session in a restart, the next message runs in a fresh session', {
  timeout: 180_000,
}, async () => {
  const chat = await conversation({ selfStart: false })
  try {
    const first = await dispatchSend(chat.app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', chat.evidence())
    const answered = chat.app.state().runs.at(-1)
    assert.equal(answered?.status, 'completed', chat.evidence())

    await chat.restartBridge()

    const before = chat.relay.requests.length
    const refused = await dispatchSend(
      chat.app,
      'operation-recall',
      'what word did I ask you to keep?',
    )
    assert.equal(refused.kind, 'accepted', chat.evidence())
    const refusedRun = chat.app.state().runs.at(-1)
    assert.ok(refusedRun !== undefined)
    assert.equal(chat.messagesSince(before).length, 1, chat.evidence())
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron'], chat.evidence())
    assertRefused(
      chat,
      refusedRun.id,
      `The provider no longer has Claude Code's session for this conversation, so this message did not run. ${FRESH_SESSION}`,
      { status: 'unknown_session', next: 'fresh-session' },
    )

    const again = await dispatchSend(
      chat.app,
      'operation-recall-again',
      'what word did I ask you to keep?',
    )
    assert.equal(again.kind, 'accepted', chat.evidence())
    const next = chat.app.state().runs.at(-1)
    assert.ok(next !== undefined && next.id !== refusedRun.id, chat.evidence())
    assert.equal(next.status, 'completed', chat.evidence())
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

test('after the runner takes turns outside Braid, a Bridge that admits the observed boundary continues the same session from there', {
  timeout: 180_000,
}, async () => {
  const chat = await conversation({ selfStart: true })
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

    await until(() => chat.runnerLines().includes('self-started turn'), 'the self-started turn')
    await new Promise((resolve) => setTimeout(resolve, 500))

    const refused = await dispatchSend(
      chat.app,
      'operation-recall',
      'what word did I ask you to keep?',
    )
    assert.equal(refused.kind, 'accepted', chat.evidence())
    const refusedRun = chat.app.state().runs.at(-1)
    assert.ok(refusedRun !== undefined)
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron'], chat.evidence())
    assertRefused(
      chat,
      refusedRun.id,
      'Claude Code ran a turn on its own outside Braid after its last reply, so this message did not run. Send it again to continue from where Claude Code is now.',
      { status: 'boundary_mismatch', next: 'continue-from-actual' },
    )
    // The journal keeps where the session was and where the provider observed it.
    const record = refusedRun.nativeContinuationRefusal
    assert.equal(record?.expectedBoundary?.sessionId, answered.providerSessionId, chat.evidence())
    assert.equal(record?.actualBoundary?.sessionId, answered.providerSessionId, chat.evidence())
    assert.equal(record?.actualBoundary?.runId, record?.expectedBoundary?.runId, chat.evidence())
    assert.notDeepEqual(
      record?.actualBoundary?.boundary,
      record?.expectedBoundary?.boundary,
      chat.evidence(),
    )

    // The runner moves on again before the message is sent again: the continuation is refused
    // the same way, naming where the session is now, and still continues from there.
    assert.ok(answered.harnessSessionId !== undefined, chat.evidence())
    chat.moveRunnerAgain(answered.harnessSessionId)
    await until(
      () => chat.runnerLines().split('self-started turn').length === 3,
      `the second turn outside Braid; ${chat.evidence()}`,
    )
    await new Promise((resolve) => setTimeout(resolve, 500))
    const refusedAgain = await dispatchSend(
      chat.app,
      'operation-recall-moved-again',
      'what word did I ask you to keep?',
    )
    assert.equal(refusedAgain.kind, 'accepted', chat.evidence())
    const refusedAgainRun = chat.app.state().runs.at(-1)
    assert.ok(refusedAgainRun !== undefined && refusedAgainRun.id !== refusedRun.id)
    assert.deepEqual(chat.runnerTurns(), ['remember the word heron'], chat.evidence())
    assertRefused(
      chat,
      refusedAgainRun.id,
      'Claude Code ran a turn on its own outside Braid after its last reply, so this message did not run. Send it again to continue from where Claude Code is now.',
      { status: 'boundary_mismatch', next: 'continue-from-actual' },
    )
    assert.notDeepEqual(
      refusedAgainRun.nativeContinuationRefusal?.actualBoundary?.boundary,
      record?.actualBoundary?.boundary,
      chat.evidence(),
    )

    // Sending again continues the same native session from the observed boundary.
    const before = chat.relay.requests.length
    const again = await dispatchSend(
      chat.app,
      'operation-recall-again',
      'what word did I ask you to keep?',
    )
    assert.equal(again.kind, 'accepted', chat.evidence())
    const next = chat.app.state().runs.at(-1)
    assert.ok(next !== undefined && next.id !== refusedRun.id, chat.evidence())
    assert.equal(next.status, 'completed', chat.evidence())
    assert.equal(next.providerSessionId, answered.providerSessionId, chat.evidence())
    // The runtime admits a native continuation and then runs it: both requests name /continue.
    const sent = chat.messagesSince(before)
    assert.ok(
      sent.length > 0 && sent.every((request) => /\/continue(?:\?|$)/u.test(request.path)),
      chat.evidence(),
    )
    assert.ok(
      !chat.relay.requests
        .slice(before)
        .some((request) => request.method === 'POST' && request.path === '/v1/sessions'),
      `no new provider session; ${chat.evidence()}`,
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
