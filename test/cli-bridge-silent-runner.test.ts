/**
 * A runner that goes quiet mid-turn, through the production CLI Bridge adapter over HTTP to the
 * Bridge stand-in, with Braid's encrypted journal. The Bridge admits the turn and then sends
 * nothing, while every status read still reports the run running: OpenCode did this after refusing
 * a free-quota turn (150 s, gate sandbox-d6165c76), and a fresh Sandbox first turn sat reconnecting
 * at 240 s (gate sandbox-7473f82d). Claude Code does it for as long as it writes one long answer.
 * The watchdog bounds come from the execution port, shortened as the other watchdog proofs shorten
 * them.
 *
 * Nothing Braid can read tells a hung runner from a busy one. Calling the run failed sent the next
 * message into a second session beside the first one's live process. So the run stays open for as
 * long as its provider reports it live, the next message waits behind it with the reason in view,
 * and it goes on in the same session once the runner has answered.
 *
 * A runner that really hangs would hold that message for ever. After an hour without a word, with
 * no tool running, no background job and no open question, the waiting message ends the run: the
 * provider confirms that nothing of it runs, and only then does the message go on, in the same
 * session. A background job is kept from it in cli-bridge-background-job.test.ts.
 *
 * A runner inside a tool call is silent until the tool returns: a 10-minute build or test suite
 * with buffered output sends nothing. The second case starts a tool call through the same Bridge
 * and goes quiet: only the longer tool limit makes that silence worth a word, and it names the tool.
 *
 * A run that waits on a person's answer is silent by design. The last case keeps that wait from
 * counting, and no stand-in Bridge here can ask a question, so it runs on the deterministic
 * provider at the same port.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createBraidApplication, createDurableBraidApplication } from '../src/app/composition.js'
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
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'
import {
  type RuntimeBridgeRequest,
  type RuntimeBridgeServer,
  type RuntimeBridgeServerOptions,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

const now = '2026-12-16T00:00:00.000Z'
/** Each silence of this long asks the provider and replays, as 45 s does in production. */
const IDLE_MS = 250
/** The 5-minute silence limit, shortened. */
const SILENCE_LIMIT_MS = 3_000
/** The 60-minute limit for a run inside a tool call, shortened. */
const TOOL_SILENCE_LIMIT_MS = 8_000
/** The 60-minute limit after which a waiting message ends a silent run, shortened. */
const HUNG_LIMIT_MS = 5_000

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
function withWatchdogBounds(execution: ExecutionPort, hungLimitMs?: number): ExecutionPort {
  return new Proxy(execution, {
    get(target, property) {
      if (property === 'hungLimitMs') return hungLimitMs
      if (property === 'streamIdleMs') return IDLE_MS
      if (property === 'statusTimeoutMs') return 2_000
      if (property === 'silenceLimitMs') return SILENCE_LIMIT_MS
      if (property === 'toolSilenceLimitMs') return TOOL_SILENCE_LIMIT_MS
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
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

/** One OpenCode conversation over the stand-in Bridge, whose turns end only when told to. */
async function withOpenCode(
  bridgeOptions: Pick<RuntimeBridgeServerOptions, 'responseText' | 'tools' | 'cancellation'>,
  run: (app: BraidApplication, bridge: RuntimeBridgeServer) => Promise<void>,
  hungLimitMs?: number,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'braid-silent-runner-'))
  const bridge = await startRuntimeBridgeServer({
    ...bridgeOptions,
    advertisedModels: [{ id: 'opencode/opencode/big-pickle', backend: 'opencode' }],
    holdStreams: true,
  })
  const configuration = production(bridge.endpoint)
  const composition = createProductionComposition({ ...configuration, workspaceRoot: root })
  const { app } = await createDurableBraidApplication({
    path: join(root, 'braid.db'),
    workspaceRoot: root,
    credentialStore: new MemoryCredentialStore(),
    production: configuration,
    execution: withWatchdogBounds(composition.execution, hungLimitMs),
    ids: new RandomIds(),
  })
  try {
    app.initialize(root)
    await app.whenDurable()
    const [connection] = configuration.connections
    assert.ok(connection)
    await selectBridge(app, connection)
    await app.whenDurable()
    await run(app, bridge)
  } finally {
    bridge.complete()
    await closeWithin(app)
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
}

/** The reasons Braid gave for a reconnecting run, in order. */
function reconnectReasons(app: BraidApplication, runId: string): readonly string[] {
  return app
    .events()
    .flatMap(({ event }) =>
      event.kind === 'run.reconnecting' && event.runId === runId && event.detail !== undefined
        ? [event.detail]
        : [],
    )
}

/** Waits until the run has been called silent, or has ended, whichever comes first. */
async function calledSilentOrEnded(app: BraidApplication, runId: string): Promise<void> {
  await waitFor(`run ${runId} to be called silent or to end`, () => {
    const run = app.state().runs.find((candidate) => candidate.id === runId)
    return (
      run?.terminalAt !== undefined ||
      reconnectReasons(app, runId).some((reason) => reason.includes('has sent nothing'))
    )
  })
}

test('a runner silent past the limit keeps its run open, and the next message waits, says why and continues the session', {
  timeout: 120_000,
}, async () => {
  let quietRunId: unknown
  await withOpenCode(
    {
      // The first turn is admitted and says nothing for long; the next one answers.
      responseText: (body) => {
        quietRunId ??= body.run_id
        return body.run_id === quietRunId ? '' : 'CONTINUED'
      },
    },
    async (app, bridge) => {
      const controller = createApplicationUiController(app)
      const started = performance.now()
      const send = app.send({
        operationId: 'operation-silent-runner-send',
        text: 'Keep working on the refactor.',
      })
      await send.admissionReady
      const quiet = () => app.state().runs.find((run) => run.id === send.runId)
      await calledSilentOrEnded(app, send.runId)
      const elapsedMs = Math.round(performance.now() - started)
      assert.equal(
        quiet()?.status,
        'reconnecting',
        `after ${elapsedMs} ms of silence the run is ${quiet()?.status}: ${quiet()?.terminalReason}`,
      )
      assert.ok(elapsedMs >= SILENCE_LIMIT_MS, `called silent after ${elapsedMs} ms`)

      // The person sends the next message while the runner is quiet.
      const queued = await controller.dispatch({
        type: 'queue',
        operationId: 'operation-silent-runner-next',
        text: 'Carry on from where you stopped.',
        runId: send.runId,
      })
      assert.equal(queued.kind, 'accepted', JSON.stringify(queued))
      assert.partialDeepStrictEqual(controller.view().queue, [
        {
          text: 'Carry on from where you stopped.',
          status: 'queued',
          reason:
            'the runner has sent nothing for 3 seconds; its provider still reports the run as streaming',
        },
      ])

      // Another limit passes: the run is still open, said so once, and nothing ran beside it.
      await sleep(SILENCE_LIMIT_MS + 1_000)
      assert.equal(quiet()?.status, 'reconnecting', `it ended: ${quiet()?.terminalReason}`)
      assert.equal(
        reconnectReasons(app, send.runId).filter((reason) => reason.includes('has sent nothing'))
          .length,
        1,
      )
      assert.equal(bridge.requests.length, 1)
      assert.equal(bridge.cancellations.length, 0)
      assert.equal(bridge.closedSessions.length, 0)

      // The runner was only busy. Its turn ends, and the message goes on in the same session.
      bridge.complete(send.runId)
      await waitFor('the next turn at the Bridge', () => bridge.requests.length === 2)
      bridge.complete()
      await waitFor('the end of the next turn', () => app.state().runs[1]?.status === 'completed')
      assert.equal(quiet()?.status, 'completed', `it ended: ${quiet()?.terminalReason}`)
      assert.equal(app.state().messages.at(-1)?.text, 'CONTINUED')
      assert.equal(app.state().runs[1]?.providerSessionId, quiet()?.providerSessionId)
      assert.equal(typeof sessionOf(bridge.requests[0]), 'string')
      assert.equal(sessionOf(bridge.requests[1]), sessionOf(bridge.requests[0]))
      assert.equal(app.state().queuedInputs.length, 0)
      assert.equal(app.storageFailure(), undefined)
    },
  )
})

test('a runner silent inside its tool call is called silent only at the tool limit, by the name of the tool', {
  timeout: 120_000,
}, async () => {
  await withOpenCode(
    {
      // The turn starts a build and says nothing more: the Bridge holds the tool's result.
      responseText: 'BUILD_DONE',
      tools: [
        {
          id: 'call-build',
          name: 'bash',
          input: { command: 'pnpm test' },
          outcome: { status: 'completed', output: 'ok' },
        },
      ],
    },
    async (app, bridge) => {
      const send = app.send({ operationId: 'operation-silent-tool-send', text: 'Run the tests.' })
      await send.admissionReady
      const building = () => app.state().runs.find((run) => run.id === send.runId)
      const toolStarted = () =>
        app
          .events()
          .find(
            ({ event }) =>
              (event.kind === 'run.tool.call' && event.runId === send.runId) ||
              (event.kind === 'run.part.updated' &&
                event.runId === send.runId &&
                event.part.kind === 'tool-call' &&
                event.part.status === 'running'),
          )
      await waitFor('the bash tool call at Braid', () => toolStarted() !== undefined)

      await calledSilentOrEnded(app, send.runId)
      assert.equal(building()?.status, 'reconnecting', `it ended: ${building()?.terminalReason}`)
      assert.ok(bridge.replays.length >= 2, `Braid replayed ${bridge.replays.length} times`)
      assert.deepEqual(
        reconnectReasons(app, send.runId).filter((reason) => reason.includes('has sent nothing')),
        [
          'the runner has sent nothing for 8 seconds while its bash tool call runs; ' +
            'its provider still reports the run as streaming',
        ],
      )
      const called = app
        .events()
        .find(
          ({ event }) =>
            event.kind === 'run.reconnecting' &&
            event.runId === send.runId &&
            event.detail?.includes('has sent nothing') === true,
        )
      const toolMs =
        Date.parse(called?.occurredAt ?? '') - Date.parse(toolStarted()?.occurredAt ?? '')
      assert.ok(
        toolMs >= TOOL_SILENCE_LIMIT_MS - 500,
        `called silent after ${toolMs} ms with its tool open`,
      )

      // The build returns at last, in the run that started it.
      bridge.complete(send.runId)
      await waitFor('the end of the build', () => building()?.terminalAt !== undefined)
      assert.equal(building()?.status, 'completed', `it ended: ${building()?.terminalReason}`)
      assert.equal(app.state().messages.at(-1)?.text, 'BUILD_DONE')
      assert.equal(bridge.requests.length, 1)
      assert.equal(bridge.cancellations.length, 0)
    },
  )
})

/** A first turn that is admitted and never says a word, and later turns that answer. */
function hangsOnce(): NonNullable<RuntimeBridgeServerOptions['responseText']> {
  let hungRunId: unknown
  return (body) => {
    hungRunId ??= body.run_id
    return body.run_id === hungRunId ? '' : 'CONTINUED'
  }
}

/** Where each of these stands in Braid's journal, so one can be shown to come before the other. */
function journalIndex(
  app: BraidApplication,
  kind: 'run.finished' | 'run.requested',
  runId: string | undefined,
): number {
  return app
    .events()
    .findIndex(({ event }) => event.kind === kind && 'runId' in event && event.runId === runId)
}

test('a message that waits behind a runner silent for the hung limit ends the run, and goes on in the same session', {
  timeout: 120_000,
}, async () => {
  await withOpenCode(
    { responseText: hangsOnce() },
    async (app, bridge) => {
      const recording = new FlowRecording(
        'hung-runner',
        process.env.BRAID_HUNG_RUNNER_CAPTURE_ROOT,
        100,
        30,
      )
      const { terminal } = recording
      let operation = 0
      const view = new BraidTerminalApp({
        controller: createApplicationUiController(app),
        tui: new TuiMainScreen(terminal),
        theme: createBraidTheme(false),
        workspace: '/workspace',
        nextOperationId: () => `operation-hung-runner-${++operation}`,
      })
      const done = view.start()
      const type = async (text: string) => {
        terminal.sendInput(text)
        await waitFor('the typed text', () => view.editor.getText() === text)
        terminal.sendInput('\r')
      }
      const hung = () => app.state().runs[0]
      try {
        const started = performance.now()
        await type('Keep working on the refactor.')
        await waitFor('the first turn at the Bridge', () => bridge.requests.length === 1)
        await calledSilentOrEnded(app, hung()?.id ?? '')
        await type('Carry on from where you stopped.')
        await waitFor('the waiting message', () => app.state().queuedInputs.length === 1)
        await recording.frame('waits-behind-the-silent-runner')
        assert.equal(bridge.cancellations.length, 0)

        await waitFor('the end of the hung run', () => hung()?.terminalAt !== undefined)
        const elapsedMs = Math.round(performance.now() - started)
        assert.ok(elapsedMs >= HUNG_LIMIT_MS, `it ended after ${elapsedMs} ms`)
        assert.deepEqual(
          bridge.cancellations.map(({ runId }) => runId),
          [hung()?.id],
        )
        assert.equal(hung()?.status, 'failed')
        assert.equal(hung()?.error, 'RUNNER_SILENT')
        assert.match(
          hung()?.terminalReason ?? '',
          /^the runner sent nothing for 5 seconds or more while a message waited, so Braid stopped it at \d\d:\d\d UTC$/u,
        )

        // The message goes only then, once, and the runner has the session it had.
        await waitFor('the next turn at the Bridge', () => bridge.requests.length === 2)
        bridge.complete()
        await waitFor('the end of the next turn', () => app.state().runs[1]?.status === 'completed')
        const next = app.state().runs[1]
        const ended = journalIndex(app, 'run.finished', hung()?.id)
        assert.ok(ended >= 0 && ended < journalIndex(app, 'run.requested', next?.id))
        assert.equal(typeof sessionOf(bridge.requests[0]), 'string')
        assert.equal(sessionOf(bridge.requests[1]), sessionOf(bridge.requests[0]))
        assert.equal(next?.providerSessionId, hung()?.providerSessionId)
        assert.match(bridge.requests[1]?.rawBody ?? '', /Carry on from where you stopped\./u)
        assert.equal(app.state().messages.at(-1)?.text, 'CONTINUED')
        assert.equal(app.state().queuedInputs.length, 0)
        assert.equal(app.state().runs.length, 2)
        assert.equal(bridge.closedSessions.length, 0)
        assert.equal(app.storageFailure(), undefined)
        await recording.frame('stopped-and-gone-on')
        await recording.finish('A message behind a runner that hangs')
      } finally {
        view.stop()
        await done
      }
    },
    HUNG_LIMIT_MS,
  )
})

const NOT_CONFIRMED =
  /^the runner sent nothing for 5 seconds or more while a message waited; Braid asked its provider to stop it at \d\d:\d\d UTC, and the provider has not confirmed that it stopped/u

for (const { answer, mode, status } of [
  { answer: 'refuses to stop it', mode: 'rejected', status: 'reconnecting' },
  { answer: 'cannot prove it gone', mode: 'unproven', status: 'unknown' },
] as const)
  test(`behind a silent runner whose provider ${answer}, the message stays queued and says so`, {
    timeout: 120_000,
  }, async () => {
    await withOpenCode(
      { responseText: hangsOnce(), cancellation: { mode } },
      async (app, bridge) => {
        const controller = createApplicationUiController(app)
        const send = app.send({
          operationId: 'operation-unconfirmed-send',
          text: 'Keep working on the refactor.',
        })
        await send.admissionReady
        app.queueInput({
          operationId: 'operation-unconfirmed-next',
          text: 'Carry on from where you stopped.',
          runId: send.runId,
        })
        const run = () => app.state().runs.find((candidate) => candidate.id === send.runId)
        const queued = () => controller.view().queue?.[0]
        await waitFor(
          'the reason on the waiting message',
          () => NOT_CONFIRMED.test(queued()?.reason ?? '') && run()?.status === status,
        )
        // Many looks later nothing has started beside it, and nobody was asked to stop it again.
        await sleep(HUNG_LIMIT_MS + 1_000)
        assert.equal(run()?.status, status, `it ended: ${run()?.terminalReason}`)
        assert.match(queued()?.reason ?? '', NOT_CONFIRMED)
        assert.equal(bridge.requests.length, 1)
        assert.equal(bridge.cancellations.length, 1)
        assert.equal(app.state().runs.length, 1)
        assert.equal(app.state().queuedInputs.length, 1)
        assert.equal(
          reconnectReasons(app, send.runId).filter((reason) => NOT_CONFIRMED.test(reason)).length,
          1,
        )
        if (mode !== 'rejected') return

        // The runner was at work after all. Its answer counts, and the message goes on after it.
        bridge.complete(send.runId)
        await waitFor('the next turn at the Bridge', () => bridge.requests.length === 2)
        assert.equal(run()?.status, 'completed', `it ended: ${run()?.terminalReason}`)
        assert.equal(sessionOf(bridge.requests[1]), sessionOf(bridge.requests[0]))
      },
      HUNG_LIMIT_MS,
    )
  })

test('a message that waits behind a running tool call never ends the run', {
  timeout: 120_000,
}, async () => {
  await withOpenCode(
    {
      responseText: 'BUILD_DONE',
      tools: [
        {
          id: 'call-build',
          name: 'bash',
          input: { command: 'pnpm test' },
          outcome: { status: 'completed', output: 'ok' },
        },
      ],
    },
    async (app, bridge) => {
      const send = app.send({ operationId: 'operation-hung-tool-send', text: 'Run the tests.' })
      await send.admissionReady
      const building = () => app.state().runs.find((run) => run.id === send.runId)
      await waitFor('the bash tool call at Braid', () =>
        app
          .state()
          .messages.some((message) =>
            message.parts.some((part) => part.kind === 'tool-call' && part.status === 'running'),
          ),
      )
      app.queueInput({
        operationId: 'operation-hung-tool-next',
        text: 'Then fix what fails.',
        runId: send.runId,
      })
      await sleep(HUNG_LIMIT_MS + 2_000)
      assert.equal(building()?.terminalAt, undefined, `it ended: ${building()?.terminalReason}`)
      assert.equal(bridge.cancellations.length, 0)
      assert.equal(bridge.requests.length, 1)
      assert.equal(app.state().queuedInputs.length, 1)

      bridge.complete(send.runId)
      await waitFor('the next turn at the Bridge', () => bridge.requests.length === 2)
      assert.equal(building()?.status, 'completed', `it ended: ${building()?.terminalReason}`)
      assert.equal(bridge.cancellations.length, 0)
    },
    HUNG_LIMIT_MS,
  )
})

test('a run waiting on a person is never called silent or ended, however long the answer takes', {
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
  let cancellations = 0
  const execution: ExecutionPort = {
    streamIdleMs: IDLE_MS,
    statusTimeoutMs: 2_000,
    silenceLimitMs: 1_000,
    hungLimitMs: 1_000,
    cancelRun: async ({ operationId }) => {
      cancellations += 1
      return { operationId, outcome: 'accepted' }
    },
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
    app.queueInput({
      operationId: 'operation-waiting-next',
      text: 'And write down what you removed.',
      runId: sent.runId,
    })
    // Four silence limits pass while the person has not answered, and a message waits.
    const waitingSince = performance.now()
    await waitFor(
      'provider status reads across four silence limits',
      () => performance.now() - waitingSince >= 4_000 && statusReads >= 2,
    )
    const run = app.state().runs[0]
    assert.equal(run?.status, 'reconnecting', JSON.stringify(run?.terminalReason))
    assert.equal(pending(), true)
    assert.equal(cancellations, 0)
    assert.equal(app.state().queuedInputs.length, 1)
    assert.ok(statusReads >= 2, `Braid asked the provider ${statusReads} times`)
    assert.deepEqual(
      reconnectReasons(app, sent.runId).filter((reason) => reason.includes('has sent nothing')),
      [],
    )
  } finally {
    await closeWithin(app)
  }
})
