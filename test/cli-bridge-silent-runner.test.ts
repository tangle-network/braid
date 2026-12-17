/**
 * A runner that stops answering mid-turn, through the production CLI Bridge adapter over HTTP to
 * the Bridge stand-in, with Braid's encrypted journal reopened by a second application. The
 * Bridge admits the turn and then sends nothing, while every status read still reports the run
 * running: OpenCode did this after refusing a free-quota turn (150 s, gate sandbox-d6165c76), and
 * a fresh Sandbox first turn sat reconnecting at 240 s (gate sandbox-7473f82d). The watchdog
 * bounds come from the execution port, shortened as the other watchdog proofs shorten them.
 *
 * Without a bound on that silence, Braid asked and replayed every idle bound for ever: the run
 * stayed reconnecting and its branch refused every message. With it, the run ends failed and
 * names the silence, the branch takes the next message after a restart on the same database, and
 * that message continues the provider session the silent run used.
 *
 * A runner inside a tool call is silent until the tool returns: a 10-minute build or test suite
 * with buffered output sends nothing, and no provider event reports its progress. The second case
 * starts a tool call through the same Bridge and goes quiet: it must outlive the silence limit and
 * end only at the longer tool limit, naming the tool.
 *
 * A run that waits on a person's answer is silent by design. The last case keeps that wait from
 * counting: ending it would discard a permission question a person had not yet read, and no
 * stand-in Bridge here can ask one, so it runs on the deterministic provider at the same port.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import {
  createBraidApplication,
  createDurableBraidApplication,
  type DurableBraidApplication,
} from '../src/app/composition.js'
import {
  createInteractionRequest,
  rebindInteractionRequest,
} from '../src/app/interaction-request.js'
import {
  createProductionComposition,
  type ProductionCompositionConfig,
} from '../src/app/production-composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import type { ExecutionPort, RunCapabilities } from '../src/ports/execution.js'
import { RandomIds } from '../src/ports/ids.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'
import {
  type RuntimeBridgeRequest,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

const now = '2026-12-16T00:00:00.000Z'
/** Each silence of this long asks the provider and replays, as 45 s does in production. */
const IDLE_MS = 250
/** The 5-minute silence limit, shortened. */
const SILENCE_LIMIT_MS = 3_000
/** The 60-minute limit for a run inside a tool call, shortened. */
const TOOL_SILENCE_LIMIT_MS = 8_000
/** Far past the limit: a run still live by then was never going to end. */
const SETTLE_MS = 60_000

function production(endpoint: string): ProductionCompositionConfig {
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-silent-runner'),
    kind: 'cli-bridge',
    name: 'Local CLI Bridge',
    endpoint,
    providerOptions: { transport: 'local' },
    createdAt: now,
    updatedAt: now,
    lastHealth: { status: 'unknown' },
  }
  return {
    profile: defineAgentProfile({
      name: 'Silent runner proof',
      harness: 'opencode',
      model: { provider: 'opencode', default: 'big-pickle' },
    }),
    connections: [connection],
    connectionId: connection.id,
  }
}

/** Select the Bridge as a person does, so the send capability reads as it would on screen. */
async function selectBridge(app: BraidApplication, connection: ConnectionRecord): Promise<void> {
  await app.configuration.selectConnection({
    connection,
    operation: {
      id: createOperationId('operation-select-silent-runner-bridge'),
      kind: 'connection-change',
      requestDigest: canonicalDigest({ command: 'select_connection', connectionId: connection.id }),
      status: 'acknowledged',
      target: { kind: 'connection', id: connection.id },
      result: { connectionId: connection.id },
      createdAt: now,
      updatedAt: now,
      acknowledgedAt: now,
    },
  })
}

/** The production execution port with short watchdog bounds, so the test runs in seconds. */
function withWatchdogBounds(execution: ExecutionPort): ExecutionPort {
  return new Proxy(execution, {
    get(target, property) {
      if (property === 'streamIdleMs') return IDLE_MS
      if (property === 'statusTimeoutMs') return 2_000
      if (property === 'silenceLimitMs') return SILENCE_LIMIT_MS
      if (property === 'toolSilenceLimitMs') return TOOL_SILENCE_LIMIT_MS
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'aborted', 'expired', 'unknown'])

async function settled(app: BraidApplication, runId: string, timeoutMs: number): Promise<void> {
  await waitFor(
    `run ${runId} to settle`,
    () => {
      const run = app.state().runs.find((candidate) => candidate.id === runId)
      return run !== undefined && TERMINAL.has(run.status)
    },
    timeoutMs,
  )
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 30_000) {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(10)
  }
}

/** The provider session a chat turn ran in, as the Bridge read it from the request. */
function sessionOf(request: RuntimeBridgeRequest | undefined): unknown {
  return request?.sessionId ?? request?.body.session_id
}

/** Close without letting a run that never ended hold the test open. */
async function closeWithin(app: BraidApplication | undefined): Promise<void> {
  if (app === undefined) return
  await Promise.race([app.close().catch(() => undefined), sleep(5_000)])
}

const NEVER = new Promise<never>(() => undefined)

test('a runner that stops answering ends failed after the silence limit, and the branch continues its session', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-silent-runner-'))
  let frozenRunId: unknown
  const bridge = await startRuntimeBridgeServer({
    advertisedModels: [{ id: 'opencode/opencode/big-pickle', backend: 'opencode' }],
    holdStreams: true,
    // The first turn is admitted and never says anything; the next one answers.
    responseText: (body) => {
      frozenRunId ??= body.run_id
      return body.run_id === frozenRunId ? '' : 'CONTINUED'
    },
  })
  const configuration = production(bridge.endpoint)
  const path = join(root, 'braid.db')
  const credentials = new MemoryCredentialStore()
  const execution = () => {
    const composition = createProductionComposition({ ...configuration, workspaceRoot: root })
    return withWatchdogBounds(composition.execution)
  }
  let first: DurableBraidApplication | undefined
  let restarted: DurableBraidApplication | undefined
  try {
    first = await createDurableBraidApplication({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      production: configuration,
      execution: execution(),
      ids: new RandomIds(),
    })
    first.app.initialize(root)
    await first.app.whenDurable()
    const [connection] = configuration.connections
    assert.ok(connection)
    await selectBridge(first.app, connection)
    await first.app.whenDurable()
    const started = performance.now()
    const send = first.app.send({
      operationId: 'operation-silent-runner-send',
      text: 'Keep working on the refactor.',
    })
    await send.admissionReady
    await settled(first.app, send.runId, SETTLE_MS)
    const elapsedMs = Math.round(performance.now() - started)
    const silent = first.app.state().runs.find((run) => run.id === send.runId)
    const sendable = createApplicationUiController(first.app).view().capabilities['run.send']
    assert.equal(
      silent?.status,
      'failed',
      `after ${elapsedMs} ms of silence the run is ${silent?.status}, sending says ` +
        `${JSON.stringify(sendable)}, and Braid replayed it ${bridge.replays.length} times`,
    )
    assert.ok(silent)
    assert.equal(silent.error, 'RUNNER_SILENT')
    assert.equal(
      silent.terminalReason,
      'the runner stopped answering for 3 seconds; its provider last reported the run as streaming',
    )
    // It asked and replayed while the provider said the run was live, and ended at the limit.
    assert.ok(bridge.replays.length >= 2, `Braid replayed ${bridge.replays.length} times`)
    assert.ok(elapsedMs >= SILENCE_LIMIT_MS, `the run ended after ${elapsedMs} ms`)
    // Braid leaves the provider's run and session to the provider.
    assert.equal(bridge.cancellations.length, 0)
    assert.equal(bridge.closedSessions.length, 0)
    const providerSessionId = silent.providerSessionId
    assert.equal(typeof providerSessionId, 'string')
    assert.equal(sendable?.available, true, JSON.stringify(sendable))
    await send.completion
    await first.app.close()
    first = undefined

    // The journal kept the ending, and the branch takes the next message after a restart.
    restarted = await createDurableBraidApplication({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      production: configuration,
      execution: execution(),
      ids: new RandomIds(),
    })
    const restored = restarted.app.state().runs.find((run) => run.id === send.runId)
    assert.ok(restored)
    assert.equal(restored.status, 'failed')
    assert.equal(restored.error, 'RUNNER_SILENT')
    assert.equal(restored.terminalReason, silent.terminalReason)
    assert.equal(restored.providerSessionId, providerSessionId)
    assert.equal(
      createApplicationUiController(restarted.app).view().capabilities['run.send']?.available,
      true,
    )
    const next = restarted.app.send({
      operationId: 'operation-silent-runner-next',
      text: 'Carry on from where you stopped.',
    })
    await next.admissionReady
    await waitFor('the next turn at the Bridge', () => bridge.requests.length === 2)
    bridge.complete(next.runId)
    await next.completion
    const continued = restarted.app.state().runs.find((run) => run.id === next.runId)
    assert.ok(continued)
    assert.equal(continued.status, 'completed', JSON.stringify(continued))
    assert.equal(restarted.app.state().messages.at(-1)?.text, 'CONTINUED')
    // The next message continued the provider session the silent run used.
    assert.equal(continued.providerSessionId, providerSessionId)
    assert.equal(typeof sessionOf(bridge.requests[0]), 'string')
    assert.equal(sessionOf(bridge.requests[1]), sessionOf(bridge.requests[0]))
    assert.equal(restarted.app.storageFailure(), undefined)
  } finally {
    await closeWithin(first?.app)
    await closeWithin(restarted?.app)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a runner silent inside its tool call outlives the silence limit and ends at the tool limit', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-silent-tool-'))
  // The turn starts a build and says nothing more: the Bridge holds the tool's result.
  const bridge = await startRuntimeBridgeServer({
    advertisedModels: [{ id: 'opencode/opencode/big-pickle', backend: 'opencode' }],
    holdStreams: true,
    responseText: 'BUILD_DONE',
    tools: [
      {
        id: 'call-build',
        name: 'bash',
        input: { command: 'pnpm test' },
        outcome: { status: 'completed', output: 'ok' },
      },
    ],
  })
  const configuration = production(bridge.endpoint)
  let durable: DurableBraidApplication | undefined
  try {
    const composition = createProductionComposition({ ...configuration, workspaceRoot: root })
    durable = await createDurableBraidApplication({
      path: join(root, 'braid.db'),
      workspaceRoot: root,
      credentialStore: new MemoryCredentialStore(),
      production: configuration,
      execution: withWatchdogBounds(composition.execution),
      ids: new RandomIds(),
    })
    const { app } = durable
    app.initialize(root)
    await app.whenDurable()
    const [connection] = configuration.connections
    assert.ok(connection)
    await selectBridge(app, connection)
    await app.whenDurable()
    const send = app.send({ operationId: 'operation-silent-tool-send', text: 'Run the tests.' })
    await send.admissionReady
    const parts = () => app.state().messages.findLast((item) => item.runId === send.runId)?.parts
    await waitFor('the bash tool call at Braid', () =>
      (parts() ?? []).some((part) => part.kind === 'tool-call' && part.status === 'running'),
    )

    // Reconnection and the final event remain in the journal even if the observer is descheduled.
    await waitFor(
      'the tool run to reconnect and replay',
      () =>
        bridge.replays.length >= 2 &&
        app
          .events()
          .some(({ event }) => event.kind === 'run.reconnecting' && event.runId === send.runId),
    )
    assert.ok(bridge.replays.length >= 2, `Braid replayed ${bridge.replays.length} times`)

    // The tool limit still ends a tool that never returns, and says which tool it was.
    await settled(app, send.runId, SETTLE_MS)
    const ended = app.state().runs.find((run) => run.id === send.runId)
    assert.equal(ended?.status, 'failed', JSON.stringify(ended?.terminalReason))
    assert.ok(ended)
    assert.equal(ended.error, 'RUNNER_SILENT')
    assert.equal(
      ended.terminalReason,
      'the runner stopped answering for 8 seconds while its bash tool call ran; ' +
        'its provider last reported the run as streaming',
    )
    const toolStarted = app
      .events()
      .find(
        ({ event }) =>
          (event.kind === 'run.tool.call' && event.runId === send.runId) ||
          (event.kind === 'run.part.updated' &&
            event.runId === send.runId &&
            event.part.kind === 'tool-call' &&
            event.part.status === 'running'),
      )
    const toolEnded = app
      .events()
      .find(({ event }) => event.kind === 'run.finished' && event.runId === send.runId)
    assert.ok(toolStarted && toolEnded)
    const toolMs = Date.parse(toolEnded.occurredAt) - Date.parse(toolStarted.occurredAt)
    assert.ok(
      toolMs >= TOOL_SILENCE_LIMIT_MS - 500,
      `the run ended after ${toolMs} ms with its tool open`,
    )
    assert.equal(bridge.cancellations.length, 0)
  } finally {
    await closeWithin(durable?.app)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a run waiting on a person is never ended for silence, however long the answer takes', {
  timeout: 60_000,
}, async () => {
  const capabilities: RunCapabilities = {
    ...interactionResponseRunCapabilities(),
    streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
    controls: { cancel: true, steer: false, queue: true, status: true, recreate: true },
    events: { stableIdentity: true, sequence: true, cursor: true },
  }
  const binding = {
    runId: 'run-waiting',
    provider: 'test-provider',
    environmentId: 'environment-waiting',
    sessionId: 'session-waiting',
    executionId: 'run-waiting',
    interactionId: 'interaction-waiting',
  }
  const request = createInteractionRequest({
    id: 'interaction-waiting',
    kind: 'permission',
    title: 'Allow tool "bash"?',
    answerSpec: { fields: [{ type: 'boolean', name: 'allow', label: 'Allow', required: true }] },
    responseScopes: ['interaction'],
    binding,
  })
  let statusReads = 0
  const execution: ExecutionPort = {
    streamIdleMs: IDLE_MS,
    statusTimeoutMs: 2_000,
    silenceLimitMs: 1_000,
    capabilities: () => capabilities,
    admit: () => ({
      capabilities,
      provider: 'test-provider',
      environmentId: 'environment-waiting',
      providerSessionId: 'session-waiting',
    }),
    async *streamTurn(input) {
      yield {
        runId: input.runId,
        eventId: `${input.runId}:interaction`,
        sequence: 1,
        cursor: 'cursor-1',
        receivedAt: now,
        event: {
          type: 'interaction',
          request: rebindInteractionRequest(request, {
            ...binding,
            runId: input.runId,
            executionId: input.runId,
          }),
        },
      }
      await NEVER
    },
    // As a CLI Bridge does, the provider reports the run streaming while its question waits.
    status: async (input) => {
      statusReads += 1
      return { runId: input.runId, sessionId: 'session-waiting', status: 'streaming' }
    },
    // The replay never yields: the runner says nothing more while the question waits.
    reconnect: () => ({ [Symbol.asyncIterator]: () => ({ next: () => NEVER }) }),
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  try {
    app.initialize('/workspace')
    const sent = app.send({ operationId: 'operation-waiting-send', text: 'Clean the build.' })
    await sent.admissionReady
    const pending = () =>
      app.state().runs[0]?.interactions.some((interaction) => interaction.status === 'pending')
    await waitFor('the permission question', () => pending() === true)
    // Four silence limits pass while the person has not answered.
    const waitingSince = performance.now()
    await waitFor(
      'provider status reads across four silence limits',
      () => performance.now() - waitingSince >= 4_000 && statusReads >= 2,
    )
    const run = app.state().runs[0]
    assert.equal(run?.status, 'reconnecting', JSON.stringify(run?.terminalReason))
    assert.equal(pending(), true)
    assert.ok(statusReads >= 2, `Braid asked the provider ${statusReads} times`)
  } finally {
    await closeWithin(app)
  }
})
