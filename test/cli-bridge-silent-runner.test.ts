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
  createDurableBraidApplication,
  type DurableBraidApplication,
} from '../src/app/composition.js'
import {
  createProductionComposition,
  type ProductionCompositionConfig,
} from '../src/app/production-composition.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId } from '../src/domain/ids.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { RandomIds } from '../src/ports/ids.js'
import {
  type RuntimeBridgeRequest,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

const now = '2026-12-16T00:00:00.000Z'
/** Each silence of this long asks the provider and replays, as 45 s does in production. */
const IDLE_MS = 250
/** The 5-minute silence limit, shortened. */
const SILENCE_LIMIT_MS = 3_000
/** Far past the limit: a run still live by then was never going to end. */
const SETTLE_MS = 20_000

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

/** The production execution port with short watchdog bounds, so the test runs in seconds. */
function withWatchdogBounds(execution: ExecutionPort): ExecutionPort {
  return new Proxy(execution, {
    get(target, property) {
      if (property === 'streamIdleMs') return IDLE_MS
      if (property === 'statusTimeoutMs') return 2_000
      if (property === 'silenceLimitMs') return SILENCE_LIMIT_MS
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'aborted', 'expired', 'unknown'])

async function settled(app: BraidApplication, runId: string, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const status = app.state().runs.find((run) => run.id === runId)?.status
    if (status !== undefined && TERMINAL.has(status)) return
    await sleep(25)
  }
}

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 10_000) {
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
async function closeWithin(app: DurableBraidApplication | undefined): Promise<void> {
  if (app === undefined) return
  await Promise.race([app.app.close().catch(() => undefined), sleep(5_000)])
}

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
    const send = first.app.send({
      operationId: 'operation-silent-runner-send',
      text: 'Keep working on the refactor.',
    })
    await send.admissionReady
    const started = performance.now()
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
    // The limit counts from the provider's admission, which can precede the send's own ack.
    assert.ok(elapsedMs >= SILENCE_LIMIT_MS - 500, `the run ended after ${elapsedMs} ms`)
    assert.ok(elapsedMs < SILENCE_LIMIT_MS + 10_000, `the run ended after ${elapsedMs} ms`)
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
    await closeWithin(first)
    await closeWithin(restarted)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})
