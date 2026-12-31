import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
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
import { runOutcomeDetail } from '../src/domain/provider-values.js'
import { isRuntimeEventEnvelope } from '../src/domain/runtime-events.js'
import type { ExecutionPort, RetainedRunAdmissionRecord } from '../src/ports/execution.js'
import { RandomIds } from '../src/ports/ids.js'
import { FileCredentialStore } from './support/file-credentials.js'
import {
  type RuntimeBridgeServerOptions,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

const now = '2026-08-11T12:00:00.000Z'

function recordAdmissions(target: RetainedRunAdmissionRecord[]) {
  return async (admission: RetainedRunAdmissionRecord): Promise<void> => {
    target.push(structuredClone(admission))
  }
}

function production(endpoint: string): ProductionCompositionConfig {
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-retained-restart'),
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
      name: 'Retained restart proof',
      harness: 'pi',
      model: { provider: 'openai', default: 'openai/gpt-5' },
    }),
    connections: [connection],
    connectionId: connection.id,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline)
      throw new Error('Timed out waiting for retained CLI Bridge state')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

test('durable Braid detaches, restarts, and resumes one retained CLI Bridge job exactly once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-retained-restart-'))
  const bridge = await startRuntimeBridgeServer({
    holdStreams: true,
    responseText: 'SURVIVED_RESTART',
  })
  const configuration = production(bridge.endpoint)
  const path = join(root, 'braid.db')
  const credentials = new MemoryCredentialStore()
  let first: DurableBraidApplication | undefined
  let restarted: DurableBraidApplication | undefined
  try {
    first = await createDurableBraidApplication({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      production: configuration,
      ids: new RandomIds(),
    })
    first.app.initialize(root)
    await first.app.whenDurable()
    const send = first.app.send({
      operationId: 'operation-retained-restart-send',
      text: 'Keep working while Braid restarts.',
    })
    await send.admissionReady
    await waitFor(() => (first?.app.state().runs[0]?.lastProviderSequence ?? 0) >= 2)

    const beforeDetach = first.app.state().runs[0]
    assert.equal(beforeDetach?.lastCursor, '1:0')
    assert.equal(beforeDetach?.controlRef?.runId, send.runId)
    assert.equal(bridge.requests.length, 1)

    const detached = await first.app.detachRun({
      operationId: 'operation-retained-restart-detach',
      runId: send.runId,
    })
    await detached.completion
    await send.completion
    assert.equal(first.app.state().runs[0]?.status, 'detached')
    assert.equal(createApplicationUiController(first.app).view().status, 'detached')
    await first.app.close()
    first = undefined

    restarted = await createDurableBraidApplication({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      production: configuration,
      ids: new RandomIds(),
    })
    const restored = restarted.app.state().runs[0]
    assert.equal(restored?.status, 'detached')
    assert.equal(restored?.controlRef?.runId, send.runId)
    const controller = createApplicationUiController(restarted.app)
    assert.equal(controller.view().status, 'detached')
    assert.equal(controller.view().runs[0]?.status, 'detached')
    assert.equal(controller.view().capabilities['run.reconnect']?.available, true)

    const reconnection = controller.dispatch({
      type: 'run-command',
      operationId: 'operation-retained-restart-reconnect',
      command: 'reconnect',
      args: [],
    })
    await waitFor(() => bridge.replays.length >= 2)
    bridge.complete(send.runId)
    const result = await reconnection
    assert.equal(result.kind, 'accepted')
    const completed = restarted.app.state()

    assert.equal(bridge.requests.length, 1)
    assert.equal(completed.runs[0]?.status, 'completed')
    assert.equal(completed.runs[0]?.llmCalls, 1)
    assert.equal(completed.runs[0]?.lastCursor, '1:0')
    assert.equal(completed.messages.at(-1)?.text, 'SURVIVED_RESTART')
    assert.deepEqual(completed.missingHistory, [])
    assert.equal(
      restarted.app
        .events()
        .filter((entry) => entry.event.kind === 'run.finished' && entry.event.runId === send.runId)
        .length,
      1,
    )

    const followUp = restarted.app.send({
      operationId: 'operation-retained-restart-follow-up',
      text: 'Continue in the same provider session.',
    })
    await followUp.admissionReady
    await waitFor(() => bridge.requests.length === 2)
    bridge.complete()
    await followUp.completion
    assert.equal(bridge.requests.length, 2)
    assert.equal(typeof bridge.requests[0]?.sessionId, 'string')
    assert.equal(bridge.requests[1]?.sessionId, bridge.requests[0]?.sessionId)
    assert.equal(restarted.app.state().runs.at(-1)?.status, 'completed')
    assert.equal(restarted.app.state().runs.at(-1)?.llmCalls, 1)
  } finally {
    await first?.app.close().catch(() => undefined)
    await restarted?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('restart discovery preserves a continued provider session before the control reference is journaled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-retained-crash-window-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true })
  const configuration = production(bridge.endpoint)
  const runId = 'run/retained-crash-window'
  const providerSessionId = 'session-existing-conversation'
  const abort = new AbortController()
  const admissions: RetainedRunAdmissionRecord[] = []
  try {
    const first = createProductionComposition({ ...configuration, workspaceRoot: root })
    if (first.execution.admit === undefined) throw new Error('Retained admission is unavailable')
    const input = {
      operationId: 'operation-retained-crash-window',
      runId,
      turnId: 'turn-retained-crash-window',
      text: 'Continue the existing conversation.',
      profile: configuration.profile,
      connectionId: configuration.connectionId,
      workspaceRoot: root,
      sessionId: providerSessionId,
      signal: abort.signal,
      onRetainedAdmission: recordAdmissions(admissions),
    }
    const admission = await first.execution.admit(input)
    assert.equal(admission.providerSessionId, providerSessionId)

    const stream = first.execution.streamTurn(input)[Symbol.asyncIterator]()
    const unjournaledObservation = await stream.next()
    assert.equal(unjournaledObservation.done, false)
    assert.equal(
      unjournaledObservation.value !== undefined &&
        isRuntimeEventEnvelope(unjournaledObservation.value) &&
        unjournaledObservation.value.event.type,
      'braid.execution.observed',
    )
    assert.equal(bridge.requests[0]?.sessionId, providerSessionId)
    assert.deepEqual(
      admissions.map((entry) => entry.phase),
      ['intent', 'environment', 'dispatched'],
    )
    await stream.return?.()

    const restarted = createProductionComposition({ ...configuration, workspaceRoot: root })
    if (restarted.execution.status === undefined || restarted.execution.cancelRun === undefined) {
      throw new Error('Retained recovery controls are unavailable')
    }
    const environmentAdmission = admissions.find((entry) => entry.phase === 'environment')
    if (environmentAdmission === undefined) {
      throw new Error('The environment admission was not retained')
    }
    const snapshot = await restarted.execution.status({
      runId,
      providerSessionId,
      retainedAdmission: environmentAdmission,
    })
    assert.equal(snapshot?.runId, runId)
    assert.equal(snapshot?.sessionId, providerSessionId)
    assert.equal(snapshot?.status, 'streaming')

    const cancellation = await restarted.execution.cancelRun({
      operationId: 'operation-retained-crash-window-cancel',
      runId,
      providerSessionId,
      retainedAdmission: environmentAdmission,
    })
    assert.equal('outcome' in cancellation ? cancellation.outcome : cancellation.status, 'accepted')
    assert.equal(bridge.cancellations.length, 1)
    assert.equal(bridge.requests.length, 1)
  } finally {
    abort.abort()
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('restart discovery rejects a status response for another CLI Bridge run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-retained-foreign-run-'))
  const bridge = await startRuntimeBridgeServer({
    holdStreams: true,
    statusRunId: 'foreign-provider-run',
  })
  const configuration = production(bridge.endpoint)
  const runId = 'run/retained-foreign-identity'
  const abort = new AbortController()
  const admissions: RetainedRunAdmissionRecord[] = []
  try {
    const first = createProductionComposition({ ...configuration, workspaceRoot: root })
    if (first.execution.admit === undefined) throw new Error('Retained admission is unavailable')
    const input = {
      operationId: 'operation-retained-foreign-identity',
      runId,
      turnId: 'turn-retained-foreign-identity',
      text: 'Keep this exact run isolated.',
      profile: configuration.profile,
      connectionId: configuration.connectionId,
      workspaceRoot: root,
      signal: abort.signal,
      onRetainedAdmission: recordAdmissions(admissions),
    }
    await first.execution.admit(input)
    const stream = first.execution.streamTurn(input)[Symbol.asyncIterator]()
    await stream.next()
    await stream.return?.()

    const restarted = createProductionComposition({ ...configuration, workspaceRoot: root })
    if (restarted.execution.status === undefined) {
      throw new Error('Retained recovery controls are unavailable')
    }
    const environmentAdmission = admissions.find((entry) => entry.phase === 'environment')
    if (environmentAdmission === undefined) {
      throw new Error('The environment admission was not retained')
    }
    await assert.rejects(
      restarted.execution.status({ runId, retainedAdmission: environmentAdmission }),
      /another (?:retained )?run identity/u,
    )
    assert.equal(bridge.requests.length, 1)
  } finally {
    bridge.complete()
    abort.abort()
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('detach during execution-observation persistence stops the retained reader', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-retained-detach-race-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true })
  const configuration = production(bridge.endpoint)
  const abort = new AbortController()
  const admissions: RetainedRunAdmissionRecord[] = []
  try {
    const composition = createProductionComposition({ ...configuration, workspaceRoot: root })
    if (
      composition.execution.admit === undefined ||
      composition.execution.detachRun === undefined
    ) {
      throw new Error('Retained admission or detach control is unavailable')
    }
    const input = {
      operationId: 'operation-retained-detach-race',
      runId: 'run-retained-detach-race',
      turnId: 'turn-retained-detach-race',
      text: 'Keep this run alive while Braid persists its control reference.',
      profile: configuration.profile,
      connectionId: configuration.connectionId,
      workspaceRoot: root,
      signal: abort.signal,
      onRetainedAdmission: recordAdmissions(admissions),
    }
    await composition.execution.admit(input)

    const stream = composition.execution.streamTurn(input)[Symbol.asyncIterator]()
    const observation = await stream.next()
    assert.equal(observation.done, false)
    assert.equal(
      observation.value !== undefined &&
        isRuntimeEventEnvelope(observation.value) &&
        observation.value.event.type,
      'braid.execution.observed',
    )

    const detached = await composition.execution.detachRun({
      operationId: 'operation-retained-detach-race-control',
      runId: input.runId,
    })
    assert.equal(detached.outcome, 'accepted')
    await assert.rejects(
      stream.next(),
      (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
    )
    assert.equal(bridge.requests.length, 1)
  } finally {
    abort.abort()
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('retained control keeps provider-owned identity separate from the Braid run id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-retained-provider-identity-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true })
  const configuration = production(bridge.endpoint)
  const runId = 'run/provider-owned-identity'
  const providerSessionId = 'session-provider-owned-identity'
  const abort = new AbortController()
  const admissions: RetainedRunAdmissionRecord[] = []
  try {
    const composition = createProductionComposition({ ...configuration, workspaceRoot: root })
    if (composition.execution.admit === undefined) {
      throw new Error('Retained admission is unavailable')
    }
    const input = {
      operationId: 'operation-retained-provider-identity',
      runId,
      turnId: 'turn-retained-provider-identity',
      text: 'Keep the provider identity exact.',
      profile: configuration.profile,
      connectionId: configuration.connectionId,
      workspaceRoot: root,
      sessionId: providerSessionId,
      signal: abort.signal,
      onRetainedAdmission: recordAdmissions(admissions),
    }
    await composition.execution.admit(input)
    const stream = composition.execution.streamTurn(input)[Symbol.asyncIterator]()
    const observation = await stream.next()
    if (
      observation.done ||
      observation.value === undefined ||
      !isRuntimeEventEnvelope(observation.value) ||
      observation.value.event.type !== 'braid.execution.observed' ||
      observation.value.event.controlRef === undefined
    ) {
      throw new Error('Retained execution did not emit an exact control reference')
    }
    const controlRef = observation.value.event.controlRef
    assert.notEqual(controlRef.runId, runId)
    assert.equal(controlRef.provider, 'cli-bridge')
    assert.equal(controlRef.sessionId, providerSessionId)

    bridge.complete(controlRef.runId)
    const providerEvent = await stream.next()
    assert.equal(providerEvent.done, false)
    if (providerEvent.value === undefined || !isRuntimeEventEnvelope(providerEvent.value)) {
      throw new Error('Retained execution did not emit a provider event envelope')
    }
    assert.equal(providerEvent.value.runId, runId)

    if (composition.execution.status === undefined)
      throw new Error('Retained status is unavailable')
    await assert.rejects(
      composition.execution.status({
        runId,
        controlRef: { ...controlRef, executionId: `${controlRef.executionId}-changed` },
      }),
      /conflicts with the saved run/u,
    )
    await stream.return?.()
  } finally {
    abort.abort()
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('cancel_requested remains an unconfirmed Braid outcome', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-retained-cancel-requested-'))
  const bridge = await startRuntimeBridgeServer({
    holdStreams: true,
    cancellation: { effect: 'cancel_requested' },
  })
  const configuration = production(bridge.endpoint)
  const abort = new AbortController()
  const admissions: RetainedRunAdmissionRecord[] = []
  try {
    const composition = createProductionComposition({ ...configuration, workspaceRoot: root })
    if (
      composition.execution.admit === undefined ||
      composition.execution.cancelRun === undefined
    ) {
      throw new Error('Retained admission or cancellation is unavailable')
    }
    const input = {
      operationId: 'operation-retained-cancel-requested',
      runId: 'run-retained-cancel-requested',
      turnId: 'turn-retained-cancel-requested',
      text: 'Remain live until cancellation is confirmed.',
      profile: configuration.profile,
      connectionId: configuration.connectionId,
      workspaceRoot: root,
      signal: abort.signal,
      onRetainedAdmission: recordAdmissions(admissions),
    }
    await composition.execution.admit(input)
    const stream = composition.execution.streamTurn(input)[Symbol.asyncIterator]()
    const observation = await stream.next()
    assert.equal(observation.done, false)

    const cancellation = await composition.execution.cancelRun({
      operationId: 'operation-retained-cancel-requested-control',
      runId: input.runId,
    })
    assert.equal('outcome' in cancellation ? cancellation.outcome : cancellation.status, 'unknown')
    assert.equal('outcome' in cancellation ? cancellation.detail : undefined, 'cancel_requested')
    if (composition.execution.status === undefined)
      throw new Error('Retained status is unavailable')
    assert.equal((await composition.execution.status({ runId: input.runId }))?.status, 'streaming')
    await stream.return?.()
  } finally {
    abort.abort()
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

/** The production execution port with short watchdog bounds, so the test runs in milliseconds. */
function withWatchdogBounds(execution: ExecutionPort, boundMs: number): ExecutionPort {
  return new Proxy(execution, {
    get(target, property) {
      if (property === 'streamIdleMs' || property === 'statusTimeoutMs') return boundMs
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

test('a restarted reconnect fails typed within the bound when the provider never answers, then acknowledges a provider-confirmed re-attach', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-retained-reattach-bound-'))
  const bridgeOptions = { holdStreams: true, holdStatus: false }
  const bridge = await startRuntimeBridgeServer(bridgeOptions)
  const configuration = production(bridge.endpoint)
  const path = join(root, 'braid.db')
  const credentials = new MemoryCredentialStore()
  const boundMs = 200
  let first: DurableBraidApplication | undefined
  let restarted: DurableBraidApplication | undefined
  try {
    first = await createDurableBraidApplication({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      production: configuration,
      ids: new RandomIds(),
    })
    first.app.initialize(root)
    await first.app.whenDurable()
    const send = first.app.send({
      operationId: 'operation-reattach-bound-send',
      text: 'Keep working while Braid restarts.',
    })
    await send.admissionReady
    await waitFor(() => (first?.app.state().runs[0]?.lastProviderSequence ?? 0) >= 2)
    const detached = await first.app.detachRun({
      operationId: 'operation-reattach-bound-detach',
      runId: send.runId,
    })
    await detached.completion
    await send.completion
    await first.app.close()
    first = undefined

    restarted = await createDurableBraidApplication({
      path,
      workspaceRoot: root,
      credentialStore: credentials,
      production: configuration,
      execution: withWatchdogBounds(
        createProductionComposition({ ...configuration, workspaceRoot: root }).execution,
        boundMs,
      ),
      ids: new RandomIds(),
    })
    const controller = createApplicationUiController(restarted.app)

    // The replay is silent and the provider never answers its status read.
    bridgeOptions.holdStatus = true
    const replaysBefore = bridge.replays.length
    const failed = await controller.dispatch({
      type: 'headless-command',
      command: 'reconnect',
      operationId: 'operation-reattach-bound-unanswered',
      params: { runId: send.runId },
    })
    assert.equal(failed.kind, 'error', JSON.stringify(failed))
    assert.equal(failed.kind === 'error' ? failed.code : undefined, 'RECONNECT_FAILED')
    assert.equal(failed.kind === 'error' ? failed.retryable : undefined, true)
    assert.match(
      failed.kind === 'error' ? failed.message : '',
      /could not be re-attached: provider stream lost; the status read timed out/u,
    )
    assert.ok(bridge.replays.length > replaysBefore, 'the reconnect never asked for a replay')
    assert.equal(restarted.app.state().runs[0]?.status, 'unknown')

    // The replay stays silent, but the provider now confirms the run: the reconnect is
    // acknowledged while the run is still live, instead of only once it settles.
    bridgeOptions.holdStatus = false
    const confirmed = await controller.dispatch({
      type: 'headless-command',
      command: 'reconnect',
      operationId: 'operation-reattach-bound-confirmed',
      params: { runId: send.runId },
    })
    assert.equal(confirmed.kind, 'accepted', JSON.stringify(confirmed))
    assert.equal(restarted.app.state().runs[0]?.status, 'reconnecting')
    assert.equal(restarted.app.storageFailure(), undefined)
    assert.equal(bridge.requests.length, 1)
  } finally {
    await first?.app.close().catch(() => undefined)
    await restarted?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

/** Runs one turn in a separate braid process, up to where the provider cursor is durable. */
async function startClient(
  root: string,
  configuration: ProductionCompositionConfig,
  environment: Readonly<Record<string, string>> = {},
) {
  const child = spawn(
    process.execPath,
    [new URL('./support/cli-bridge-restart-child.js', import.meta.url).pathname],
    {
      env: {
        ...process.env,
        RESTART_ROOT: root,
        RESTART_CONFIGURATION: JSON.stringify(configuration),
        ...environment,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const exited = new Promise((resolve) => child.once('exit', resolve))
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  const runId = await new Promise<string>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      const ready = /^ready (\S+)$/mu.exec(stdout)
      if (ready?.[1] !== undefined) resolve(ready[1])
    })
    child.once('error', reject)
    child.once('exit', (code, signal) =>
      reject(new Error(`client exited early: ${String(code ?? signal)} ${stderr}`)),
    )
  })
  return {
    runId,
    kill: async () => {
      child.kill('SIGKILL')
      await exited
    },
  }
}

async function killClientMidTurn(...client: Parameters<typeof startClient>): Promise<string> {
  const { runId, kill } = await startClient(...client)
  await kill()
  return runId
}

async function restartWithoutReconnect(
  root: string,
  configuration: ProductionCompositionConfig,
  execution?: ExecutionPort,
): Promise<DurableBraidApplication> {
  return createDurableBraidApplication({
    path: join(root, 'braid.db'),
    workspaceRoot: root,
    credentialStore: new FileCredentialStore(join(root, 'credentials')),
    production: configuration,
    ...(execution === undefined ? {} : { execution }),
    ids: new RandomIds(),
  })
}

test('a braid killed mid-turn re-attaches its live CLI Bridge run on restart without /reconnect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-killed-reattach-'))
  const bridge = await startRuntimeBridgeServer({
    holdStreams: true,
    responseText: 'SURVIVED_KILL',
  })
  const configuration = production(bridge.endpoint)
  let restarted: DurableBraidApplication | undefined
  try {
    const runId = await killClientMidTurn(root, configuration)
    const replaysBefore = bridge.replays.length
    restarted = await restartWithoutReconnect(root, configuration)
    const app = restarted.app
    await waitFor(() => bridge.replays.length > replaysBefore)
    assert.equal(bridge.replays.at(-1)?.runId, runId)

    // The user's /reconnect joins the automatic re-attach instead of failing as in progress.
    const joined = createApplicationUiController(app).dispatch({
      type: 'headless-command',
      command: 'reconnect',
      operationId: 'operation-killed-reattach-user-reconnect',
      params: { runId },
    })
    bridge.complete(runId)
    const accepted = await joined
    assert.equal(accepted.kind, 'accepted', JSON.stringify(accepted))
    await waitFor(() => app.state().runs[0]?.status === 'completed')
    const completed = app.state()
    assert.equal(bridge.requests.length, 1)
    assert.equal(completed.messages.at(-1)?.text, 'SURVIVED_KILL')
    assert.deepEqual(completed.missingHistory, [])
    assert.equal(
      app
        .events()
        .filter((entry) => entry.event.kind === 'run.finished' && entry.event.runId === runId)
        .length,
      1,
    )
  } finally {
    await restarted?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a message queued on a run braid followed again after a restart goes to the same session when that run ends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-killed-queue-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true })
  const configuration = production(bridge.endpoint)
  let restarted: DurableBraidApplication | undefined
  try {
    const runId = await killClientMidTurn(root, configuration)
    const replaysBefore = bridge.replays.length
    restarted = await restartWithoutReconnect(root, configuration)
    const app = restarted.app
    await waitFor(() => bridge.replays.length > replaysBefore)
    app.queueInput({ operationId: 'operation-queued-after-restart', text: 'And then this.', runId })
    bridge.complete(runId)
    await waitFor(() => bridge.requests.length === 2)
    assert.match(bridge.requests[1]?.rawBody ?? '', /And then this\./u)
    assert.equal(bridge.requests[1]?.sessionId, bridge.requests[0]?.sessionId)
    assert.equal(bridge.sessions.length, 1)
    bridge.complete()
    await waitFor(() => app.state().runs[1]?.status === 'completed')
    assert.equal(app.state().queuedInputs.length, 0)
  } finally {
    bridge.complete()
    await restarted?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const left of ['was killed', 'detached the turn and closed'] as const) {
  test(`after a restart, a waiting message braid keeps only masked is never sent and says why, when the first braid ${left}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'braid-masked-queue-'))
    const bridge = await startRuntimeBridgeServer({ holdStreams: true })
    const configuration = production(bridge.endpoint)
    const secret = 'heron-4471'
    const masked = { operationId: 'operation-masked', text: `Then sign in with key: ${secret}` }
    const plain = { operationId: 'operation-plain', text: 'And then run the tests.' }
    let restarted: DurableBraidApplication | undefined
    try {
      const runId = await killClientMidTurn(root, configuration, {
        RESTART_QUEUED: JSON.stringify([masked, plain]),
        ...(left === 'was killed' ? {} : { RESTART_DETACH: 'yes' }),
      })
      restarted = await restartWithoutReconnect(root, configuration)
      const app = restarted.app
      const controller = createApplicationUiController(app)
      // The person reads the message and the reason at once, while the first turn still works.
      await waitFor(() => app.state().queuedInputs.length === 1, 10_000).catch(() => undefined)
      assert.deepEqual(
        controller.view().queue?.map(({ text }) => text),
        [plain.text],
        'the masked copy still waits to be sent',
      )
      const lines = controller
        .view()
        .messages.flatMap((message) => message.parts)
        .filter((part) => part.kind === 'warning')
        .map((part) => part.text)
      assert.equal(lines.length, 1, JSON.stringify(lines))
      assert.match(
        lines[0] ?? '',
        /never reached the runner\. .+ Send it again yourself\.\s+Then sign in with \[redacted secret\]/u,
      )

      // The same operations asked again: one still waits, and the other is not taken as accepted.
      const again = await controller.dispatch({ type: 'queue', ...plain, runId })
      assert.equal(again.kind, 'accepted', JSON.stringify(again))
      assert.equal(again.kind === 'accepted' && again.replayed, true)
      const refused = await controller.dispatch({ type: 'queue', ...masked, runId })
      assert.equal(refused.kind === 'error' && refused.code, 'QUEUED_NOT_SENT')

      // The first turn ends, and the message behind the refused one still goes.
      const followed = controller.dispatch({
        type: 'headless-command',
        command: 'reconnect',
        operationId: 'operation-masked-queue-reconnect',
        params: { runId },
      })
      bridge.complete(runId)
      assert.equal((await followed).kind, 'accepted')
      await waitFor(() => bridge.requests.length === 2)
      bridge.complete()
      await waitFor(() => app.state().runs[1]?.status === 'completed')
      assert.equal(app.state().runs.length, 2)
      assert.equal(app.state().queuedInputs.length, 0)
      const sent = bridge.requests.map(({ rawBody }) => rawBody)
      assert.ok(sent[1]?.includes(plain.text), sent[1] ?? 'no second request')
      assert.ok(!sent.some((body) => body.includes('sign in with')), sent.join('\n'))
      // Everything here was read back from the journal the first process wrote.
      assert.ok(!JSON.stringify([app.events(), app.state()]).includes(secret))
      assert.equal(app.storageFailure(), undefined)
    } finally {
      bridge.complete()
      await restarted?.app.close().catch(() => undefined)
      await bridge.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('a waiting message the runner confirmed before the restart is not sent again when its run ends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-delivered-queue-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true })
  const configuration = production(bridge.endpoint)
  const text = 'Then run the tests.'
  let restarted: DurableBraidApplication | undefined
  try {
    const runId = await killClientMidTurn(root, configuration, {
      RESTART_QUEUED: JSON.stringify([{ operationId: 'operation-delivered', text }]),
      RESTART_DELIVERED: 'yes',
    })
    const replaysBefore = bridge.replays.length
    restarted = await restartWithoutReconnect(root, configuration)
    const app = restarted.app
    await waitFor(() => bridge.replays.length > replaysBefore)
    assert.equal(app.state().queuedInputs.length, 1)
    bridge.complete(runId)
    await waitFor(() => app.state().queuedInputs.length === 0)
    assert.equal(app.state().runs.length, 1, 'a message the runner already has was sent again')
    assert.deepEqual(
      bridge.steers.map(({ message }) => message),
      [text],
    )
    // The conversation shows it, though its run had ended when Braid took it out of the queue.
    const shown = app
      .state()
      .messages.flatMap(({ parts }) => parts)
      .filter((part) => part.metadata?.sentByUser === true)
    assert.deepEqual(
      shown.map((part) => part.text),
      [text],
    )
    assert.equal(app.storageFailure(), undefined)
  } finally {
    bridge.complete()
    await restarted?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const holder of ['lives', 'was killed'] as const) {
  test(`a masked message that outlasts the turn it was queued behind is ${holder === 'lives' ? 'left to the live braid that holds its text' : 'refused in plain view once that braid was killed'}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'braid-second-queue-'))
    const bridge = await startRuntimeBridgeServer({ holdStreams: true })
    const configuration = production(bridge.endpoint)
    const secret = 'heron-4471'
    const masked = { operationId: 'operation-masked', text: `Then sign in with key: ${secret}` }
    const plain = { operationId: 'operation-plain', text: 'First run the tests.' }
    let client: Awaited<ReturnType<typeof startClient>> | undefined
    let second: DurableBraidApplication | undefined
    try {
      client = await startClient(root, configuration, {
        RESTART_QUEUED: JSON.stringify([plain, masked]),
      })
      // The first turn ends. The plain message is a turn of its own now, and the masked one waits
      // for that, though it was queued behind the turn that ended.
      bridge.complete(client.runId)
      await waitFor(() => bridge.requests.length === 2)

      if (holder === 'was killed') await client.kill()
      second = await restartWithoutReconnect(root, configuration)
      if (holder === 'lives') {
        const { app } = second
        const waits = () =>
          app.state().queuedInputs.some(({ operationId }) => operationId === masked.operationId)
        await waitFor(() => !waits(), 3_000).catch(() => undefined)
        assert.ok(waits(), 'the second braid refused a message that the first one still holds')
        await app.close()
        bridge.complete()
        await waitFor(() => bridge.requests.length === 3)
        assert.ok(
          bridge.requests[2]?.rawBody.includes(masked.text),
          bridge.requests[2]?.rawBody ?? 'no third request',
        )
        return
      }
      // Nobody holds the text any more, and the line belongs to a turn that has ended.
      const controller = createApplicationUiController(second.app)
      const lines = () =>
        controller
          .view()
          .messages.flatMap((message) => message.parts)
          .filter((part) => part.kind === 'warning')
          .map((part) => part.text)
      await waitFor(() => lines().length > 0, 10_000).catch(() => undefined)
      assert.equal(lines().length, 1, 'the message left the queue without a word')
      assert.match(
        lines()[0] ?? '',
        /never reached the runner\. .+ Send it again yourself\.\s+Then sign in with \[redacted secret\]/u,
      )
      assert.ok(!bridge.requests.some(({ rawBody }) => rawBody.includes('sign in with')))
      assert.equal(second.app.storageFailure(), undefined)
    } finally {
      bridge.complete()
      await client?.kill()
      await second?.app.close().catch(() => undefined)
      await bridge.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('a message that a second braid called never sent is not sent by the first one after all', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-refused-meanwhile-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true })
  const configuration = production(bridge.endpoint)
  const masked = { operationId: 'operation-masked', text: 'Then sign in with key: heron-4471' }
  const plain = { operationId: 'operation-plain', text: 'And then run the tests.' }
  let client: Awaited<ReturnType<typeof startClient>> | undefined
  let second: DurableBraidApplication | undefined
  try {
    client = await startClient(root, configuration, {
      RESTART_QUEUED: JSON.stringify([masked, plain]),
      RESTART_HOLD_NEXT: 'yes',
    })
    // The turn has ended and the next one is not recorded yet: no run shows that a Braid still
    // holds the message, so another one that starts now tells the person to send it again.
    bridge.complete(client.runId)
    await waitFor(() => existsSync(join(root, 'held')))
    second = await restartWithoutReconnect(root, configuration)
    const { app } = second
    await waitFor(() => app.state().queuedInputs.length === 1)
    assert.equal(app.state().queuedInputs[0]?.operationId, plain.operationId)

    // The first braid goes on. The message behind the refused one is next.
    await writeFile(join(root, 'go'), '')
    await waitFor(() => bridge.requests.length === 2)
    assert.ok(
      !bridge.requests[1]?.rawBody.includes(masked.text),
      'the runner got a message that the person was told to send again',
    )
    assert.ok(
      bridge.requests[1]?.rawBody.includes(plain.text),
      bridge.requests[1]?.rawBody ?? 'no second request',
    )
    assert.equal(app.storageFailure(), undefined)
  } finally {
    bridge.complete()
    await client?.kill()
    await second?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const kept of [
  { length: 600_000, as: 'cut off' },
  // An earlier Braid cut a text here without a mark, so this copy looks the same as its copy.
  { length: 512 * 1024, as: 'as an earlier version cut it' },
]) {
  test(`after a restart, a lost message that Braid keeps ${kept.as} is not sent, and its run says so`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'braid-cut-message-'))
    const bridgeOptions: {
      sessionCreateRefusal?: NonNullable<RuntimeBridgeServerOptions['sessionCreateRefusal']>
    } = {
      sessionCreateRefusal: {
        status: 503,
        type: 'backend_not_ready',
        message: 'backend "pi" is not ready: health probe timed out after 15000ms',
      },
    }
    const bridge = await startRuntimeBridgeServer(bridgeOptions)
    const configuration = production(bridge.endpoint)
    let restarted: DurableBraidApplication | undefined
    try {
      const runId = await killClientMidTurn(root, configuration, {
        RESTART_LOST_LENGTH: String(kept.length),
      })
      assert.equal(bridge.requests.length, 0, 'the first process never got its message through')
      delete bridgeOptions.sessionCreateRefusal
      restarted = await restartWithoutReconnect(root, configuration)
      const app = restarted.app
      const run = () => app.state().runs[0]
      assert.equal(run()?.id, runId)
      await waitFor(
        () => bridge.requests.length > 0 || ['failed', 'unknown'].includes(run()?.status ?? ''),
      )
      assert.equal(bridge.requests.length, 0, 'the beginning of a message was sent as the whole')
      const refused = run()
      assert.ok(refused?.status === 'failed', refused?.status ?? 'no run')
      assert.match(
        runOutcomeDetail(refused) ?? '',
        /never reached the runner\. .+ Send it again yourself\./u,
      )
    } finally {
      await restarted?.app.close().catch(() => undefined)
      await bridge.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

for (const failure of [
  { name: 'answers the replay with 410', replayFailureStatus: 410 },
  { name: 'reports another run identity', statusRunId: 'foreign-provider-run' },
  { name: 'never answers its status read', holdStatus: true },
]) {
  test(`a restarted braid settles its killed run unknown without /reconnect when the provider ${failure.name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'braid-killed-unknown-'))
    const bridgeOptions: {
      holdStreams: boolean
      replayFailureStatus?: number
      statusRunId?: string
      holdStatus?: boolean
    } = { holdStreams: true }
    const bridge = await startRuntimeBridgeServer(bridgeOptions)
    const configuration = production(bridge.endpoint)
    let restarted: DurableBraidApplication | undefined
    try {
      const runId = await killClientMidTurn(root, configuration)
      if (failure.replayFailureStatus !== undefined)
        bridgeOptions.replayFailureStatus = failure.replayFailureStatus
      if (failure.statusRunId !== undefined) bridgeOptions.statusRunId = failure.statusRunId
      const replaysBefore = bridge.replays.length
      restarted = await restartWithoutReconnect(
        root,
        configuration,
        withWatchdogBounds(
          createProductionComposition({ ...configuration, workspaceRoot: root }).execution,
          200,
        ),
      )
      const app = restarted.app
      // Restart reads the live status first; the re-attach then finds the provider silent.
      if (failure.holdStatus === true) {
        await waitFor(() => bridge.replays.length > replaysBefore)
        bridgeOptions.holdStatus = true
      }
      await waitFor(() => app.state().runs[0]?.status === 'unknown')
      assert.ok(bridge.replays.length > replaysBefore, 'the restart never asked for a replay')
      assert.equal(bridge.requests.length, 1)
      assert.equal(app.state().runs[0]?.id, runId)
    } finally {
      bridge.complete()
      await restarted?.app.close().catch(() => undefined)
      await bridge.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('a stalled live stream returns to running on each replayed event and to reconnecting on each later silence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-stall-resume-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true, responseText: 'BEFORE_STALL' })
  const configuration = production(bridge.endpoint)
  let durable: DurableBraidApplication | undefined
  try {
    durable = await createDurableBraidApplication({
      path: join(root, 'braid.db'),
      workspaceRoot: root,
      credentialStore: new MemoryCredentialStore(),
      production: configuration,
      execution: withWatchdogBounds(
        createProductionComposition({ ...configuration, workspaceRoot: root }).execution,
        200,
      ),
      ids: new RandomIds(),
    })
    const app = durable.app
    app.initialize(root)
    await app.whenDurable()
    const controller = createApplicationUiController(app)
    const send = app.send({ operationId: 'operation-stall-resume-send', text: 'Think quietly.' })
    await send.admissionReady

    // The stream goes silent past the idle bound: the run is reconnecting, and a message can still
    // wait behind it.
    await waitFor(() => app.state().runs[0]?.status === 'reconnecting')
    assert.equal(controller.view().capabilities['run.queue']?.available, true)

    // The provider keeps working: its next event arrives through the replay.
    bridge.progress(' AFTER_STALL')
    await waitFor(() => app.state().runs[0]?.status === 'running')
    assert.equal(controller.view().capabilities['run.queue']?.available, true)

    // A second silence in the same turn is no different, and the next event ends it.
    await waitFor(() => app.state().runs[0]?.status === 'reconnecting')
    assert.equal(controller.view().capabilities['run.queue']?.available, true)
    bridge.progress(' AGAIN')
    await waitFor(() => app.state().runs[0]?.status === 'running')
    assert.equal(controller.view().capabilities['run.queue']?.available, true)

    bridge.complete()
    await send.completion
    assert.equal(app.state().runs[0]?.status, 'completed')
    assert.equal(app.state().messages.at(-1)?.text, 'BEFORE_STALL AFTER_STALL AGAIN')
    assert.equal(
      app.events().some((entry) => entry.event.kind === 'run.unknown'),
      false,
    )
    assert.equal(app.storageFailure(), undefined)
  } finally {
    await durable?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a status read that misses its deadline once is asked again, and the live run completes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-slow-status-'))
  const bridge = await startRuntimeBridgeServer({ holdStreams: true, responseText: 'BEFORE_STALL' })
  const configuration = production(bridge.endpoint)
  let durable: DurableBraidApplication | undefined
  try {
    durable = await createDurableBraidApplication({
      path: join(root, 'braid.db'),
      workspaceRoot: root,
      credentialStore: new MemoryCredentialStore(),
      production: configuration,
      execution: withWatchdogBounds(
        createProductionComposition({ ...configuration, workspaceRoot: root }).execution,
        200,
      ),
      ids: new RandomIds(),
    })
    const app = durable.app
    app.initialize(root)
    await app.whenDurable()
    const send = app.send({ operationId: 'operation-slow-status-send', text: 'Think quietly.' })
    await send.admissionReady
    // A Bridge busy storing a reasoning flood answers the first status read after its deadline.
    bridge.slowStatusReads(1, 600)

    await waitFor(() => app.state().runs[0]?.status === 'reconnecting')
    bridge.progress(' AFTER_STALL')
    await waitFor(() => app.state().runs[0]?.status === 'running')
    bridge.complete()
    await send.completion
    assert.equal(app.state().runs[0]?.status, 'completed')
    assert.equal(app.state().messages.at(-1)?.text, 'BEFORE_STALL AFTER_STALL')
    assert.equal(
      app.events().some((entry) => entry.event.kind === 'run.unknown'),
      false,
    )
  } finally {
    await durable?.app.close().catch(() => undefined)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
})
