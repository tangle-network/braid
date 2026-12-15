/**
 * A Claude Code conversation whose runner kept working on its own after its last reply, through
 * the production composition, the published provider and the CLI Bridge package Braid installs,
 * started as its own process. The only stand-in is the `claude` executable the Bridge runs: a
 * stream-json program that answers each message and, after its first answer, takes one more turn
 * by itself, outside any Bridge turn, as Claude Code does when a background task ends after the
 * cap the Bridge holds a turn open for. No model is called.
 *
 * That self-started turn moves the native session past the boundary the Bridge recorded, so the
 * Bridge refuses the next message (HTTP 409 `context_boundary_mismatch`), and refuses the same
 * operation sent as a native continuation (`boundary_mismatch`). Braid must not send the refused
 * message again in any form: the run ends failed with a reason the person can act on. Every
 * request Braid makes passes through a counting relay.
 */
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { resolveCliBridgeCommand } from '../src/adapters/connections/local-cli-bridge-process.js'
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
function claudeStandIn(log: string): string {
  return String.raw`
const fs = require('node:fs')
const readline = require('node:readline')
if (process.argv.includes('--version')) {
  console.log('2.1.347 (Claude Code)')
  process.exit(0)
}
const log = ${JSON.stringify(log)}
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
  if (turns !== 1) return
  // The turn Claude Code takes by itself when a background task ends after the caller's turn.
  setTimeout(() => {
    init()
    answer('The background check finished.')
    fs.appendFileSync(log, 'self-started turn\n')
  }, 300)
})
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

/** Passes every request through to the Bridge unchanged and records its method and path. */
async function startRelay(target: string): Promise<Relay> {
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
): Promise<{ endpoint: string; child: ChildProcess; log: () => string }> {
  const command = resolveCliBridgeCommand({ PATH: '' })
  assert.equal(command?.source, 'package', 'the CLI Bridge package Braid depends on is installed')
  const port = await freePort()
  const logPath = join(root, 'bridge.log')
  await writeFile(logPath, '')
  const log = openSync(logPath, 'a')
  const child = spawn(command.file, [...command.args], {
    cwd: root,
    stdio: ['ignore', log, log],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_PORT: String(port),
      BRIDGE_BACKENDS: 'claude',
      BRIDGE_DATA_DIR: join(root, 'bridge-data'),
      BRIDGE_TRACE: 'off',
      CLAUDE_BIN: claudeBin,
    },
  })
  closeSync(log)
  const endpoint = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 30_000
  for (;;) {
    if (child.exitCode !== null) break
    try {
      const health = await fetch(`${endpoint}/health`)
      if (health.ok) return { endpoint, child, log: () => readFileSync(logPath, 'utf8') }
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

test('a continuation the Bridge refused is not sent again, and the run says why and what to do', {
  timeout: 120_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-continuation-refusal-')))
  const workspace = await realpath(await mkdtemp(join(root, 'workspace-')))
  const runnerLog = join(root, 'claude.log')
  const claudeBin = join(root, 'claude.cjs')
  await writeFile(claudeBin, `#!${process.execPath}\n${claudeStandIn(runnerLog)}`, { mode: 0o700 })
  const bridge = await startBridge(root, claudeBin)
  const relay = await startRelay(bridge.endpoint)
  const app = await bridgeApp(relay.endpoint, workspace)
  // A message reaches the Bridge as a turn, or as a native continuation when recovery sends it.
  const messagesSince = (index: number) =>
    relay.requests
      .slice(index)
      .filter(
        (request) =>
          request.method === 'POST' &&
          /^\/v1\/sessions\/[^/?]+\/(?:turns|continue)(?:\?|$)/u.test(request.path),
      )
  const evidence = () =>
    JSON.stringify({
      requests: relay.requests,
      runs: app.state().runs.map((run) => ({
        id: run.id,
        status: run.status,
        error: run.error,
        terminalReason: run.terminalReason,
        activity: run.activity.slice(-6),
      })),
      runner: existsSync(runnerLog) ? readFileSync(runnerLog, 'utf8') : '',
      bridge: bridge.log().slice(-1500),
    })
  try {
    const first = await dispatchSend(app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', evidence())
    assert.equal(app.state().runs.at(-1)?.status, 'completed', evidence())

    // Claude takes its own turn after the reply; give the Bridge a moment to read its output.
    await until(
      () => existsSync(runnerLog) && readFileSync(runnerLog, 'utf8').includes('self-started turn'),
      'the self-started turn',
    )
    await new Promise((resolve) => setTimeout(resolve, 500))

    assert.ok(
      app.nativeContinuationRunId() !== undefined,
      `the next message continues natively; ${evidence()}`,
    )
    const before = relay.requests.length
    const refused = await dispatchSend(app, 'operation-recall', 'what word did I ask you to keep?')
    assert.equal(refused.kind, 'accepted', evidence())
    const run = app.state().runs.at(-1)
    assert.ok(run !== undefined)

    // The Bridge saw the message once, refused it, and Braid did not send it again.
    assert.equal(
      messagesSince(before).length,
      1,
      `the refused message reached the Bridge once; ${evidence()}`,
    )
    // The runner never received the message.
    assert.equal(
      readFileSync(runnerLog, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('turn ')).length,
      1,
      evidence(),
    )

    // The run ends failed with a reason that names what happened and what to do next.
    assert.equal(run.status, 'failed', evidence())
    assert.equal(run.error, 'NATIVE_CONTINUATION_REFUSED', evidence())
    const outcome = runOutcomeDetail(run)
    assert.equal(
      outcome,
      'Claude Code kept working on its own after its last reply, outside Braid, so its session ' +
        'moved past this conversation and the provider refused this message. Nothing ran. Start a ' +
        'new conversation with /new to continue.',
      evidence(),
    )
    assert.doesNotMatch(JSON.stringify(run), /provider recovery failed/u)
    assert.ok(
      !run.activity.some((item) => item.type === 'lifecycle' && item.label === 'reconnecting'),
      `Braid did not reconnect; ${evidence()}`,
    )
  } finally {
    await app.close()
    await relay.close()
    bridge.child.kill('SIGTERM')
    if (bridge.child.exitCode === null) await once(bridge.child, 'exit')
    await rm(root, { recursive: true, force: true })
  }
})
