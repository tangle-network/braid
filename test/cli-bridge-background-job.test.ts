/**
 * A runner that leaves a command in the background: its turn is over, its process and session live,
 * and the Bridge keeps the run open for as long as the command runs, which it reports with a
 * `tool-heartbeat` for a tool call that has already returned. A test suite takes hours that way and
 * a watcher never ends.
 *
 * A message sent then belongs in that session. Waiting for the command would close the
 * conversation for hours, and a second session beside the first would have none of its memory.
 * These tests drive the production CLI Bridge adapter over HTTP against the Bridge stand-in, which
 * writes the canonical envelopes cli-bridge writes; no runner and no model is started. The first
 * one types into the real terminal app.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { defineAgentProfile, type StreamEvent } from '@tangle-network/agent-interface'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createDurableBraidApplication } from '../src/app/composition.js'
import {
  createProductionComposition,
  type ProductionCompositionConfig,
} from '../src/app/production-composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import { redactSensitiveText } from '../src/domain/redaction.js'
import { isLiveRunStatus } from '../src/domain/state.js'
import { turnTranscriptText } from '../src/domain/turn-input.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { RandomIds } from '../src/ports/ids.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'
import {
  type RuntimeBridgeNativeTurn,
  type RuntimeBridgeServer,
  type RuntimeBridgeServerOptions,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

const NOW = '2026-12-25T00:00:00.000Z'
const FIRST_ANSWER = 'The suite runs in the background.'

/** A runner that starts one command in the background and answers what it is told meanwhile. */
class RunnerWithJob {
  /** What each accepted message said, in the order the runner took them. */
  readonly taken: string[] = []
  readonly turns: RuntimeBridgeNativeTurn[] = []
  #said = 0
  readonly #onTake: (message: string) => void

  constructor(onTake: (message: string) => void = () => undefined) {
    this.#onTake = onTake
  }

  readonly play = (turn: RuntimeBridgeNativeTurn): void => {
    this.turns.push(turn)
    if (this.turns.length > 1) {
      this.say('ANSWERED_IN_THE_NEXT_TURN')
      turn.settle()
      return
    }
    turn.onSteer((message) => {
      this.taken.push(message)
      this.#onTake(message)
    })
    turn.emit(this.#tool({ status: 'pending', input: { command: 'pnpm test' } }))
    this.returnTool()
    this.say(FIRST_ANSWER)
    this.wait()
  }

  get turn(): RuntimeBridgeNativeTurn {
    const turn = this.turns.at(-1)
    assert.ok(turn, 'no turn reached the runner')
    return turn
  }

  returnTool(): void {
    this.turn.emit(
      this.#tool({
        status: 'completed',
        input: { command: 'pnpm test' },
        output: 'Command running in background with ID: job-1',
      }),
    )
  }

  say(text: string): void {
    const { runId, sessionId } = this.turn
    const messageID = `${runId}:message:${this.#said++}`
    this.turn.emit({
      type: 'message.part.updated',
      part: { id: `${messageID}:text`, sessionID: sessionId, messageID, type: 'text', text },
      delta: text,
    })
  }

  /** The model's turn is over and the command still runs. */
  wait(): void {
    this.turn.emit({
      type: 'tool-heartbeat',
      toolName: 'Bash',
      partId: this.#partId(),
      elapsedMs: 5,
    })
  }

  answer(text: string): void {
    this.say(text)
    this.wait()
  }

  #partId(): string {
    return `${this.turn.runId}:tool:job-1`
  }

  #tool(
    state: Extract<
      Extract<StreamEvent, { type: 'message.part.updated' }>['part'],
      { type: 'tool' }
    >['state'],
  ): StreamEvent {
    const { runId, sessionId } = this.turn
    return {
      type: 'message.part.updated',
      part: {
        id: this.#partId(),
        sessionID: sessionId,
        messageID: `${runId}:message:tools`,
        type: 'tool',
        callID: 'job-1',
        tool: 'Bash',
        state,
      },
    }
  }
}

interface Conversation {
  readonly app: BraidApplication
  readonly bridge: RuntimeBridgeServer
}

/** The production execution port with some of its members replaced. */
function withMembers(execution: ExecutionPort, members: Partial<ExecutionPort>): ExecutionPort {
  return new Proxy(execution, {
    get(target, property) {
      if (Object.hasOwn(members, property)) return Reflect.get(members, property)
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

async function withConversation(
  bridgeOptions: Pick<RuntimeBridgeServerOptions, 'nativeRunner' | 'refuseSteers' | 'steerFault'>,
  run: (conversation: Conversation) => Promise<void>,
  members?: Partial<ExecutionPort>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'braid-background-job-'))
  const bridge = await startRuntimeBridgeServer({
    ...bridgeOptions,
    advertisedModels: [{ id: 'claude-code/claude-opus-5-5', backend: 'claude-code' }],
    nativeRetainedBackends: ['claude-code'],
  })
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-background-job'),
    kind: 'cli-bridge',
    name: 'Local CLI Bridge',
    endpoint: bridge.endpoint,
    providerOptions: { transport: 'local' },
    createdAt: NOW,
    updatedAt: NOW,
    lastHealth: { status: 'unknown' },
  }
  const production: ProductionCompositionConfig = {
    profile: defineAgentProfile({
      name: 'Background job proof',
      harness: 'claude-code',
      model: { default: 'claude-opus-5-5' },
    }),
    connections: [connection],
    connectionId: connection.id,
  }
  const { app } = await createDurableBraidApplication({
    path: join(root, 'braid.db'),
    workspaceRoot: root,
    credentialStore: new MemoryCredentialStore(),
    production,
    ...(members === undefined
      ? {}
      : {
          execution: withMembers(
            createProductionComposition({ ...production, workspaceRoot: root }).execution,
            members,
          ),
        }),
    ids: new RandomIds(),
  })
  try {
    app.initialize(root)
    await app.whenDurable()
    await app.configuration.selectConnection({
      connection,
      operation: {
        id: createOperationId('operation-select-background-job-bridge'),
        kind: 'connection-change',
        requestDigest: canonicalDigest({
          command: 'select_connection',
          connectionId: connection.id,
        }),
        status: 'acknowledged',
        target: { kind: 'connection', id: connection.id },
        result: { connectionId: connection.id },
        createdAt: NOW,
        updatedAt: NOW,
        acknowledgedAt: NOW,
      },
    })
    await app.whenDurable()
    await run({ app, bridge })
  } finally {
    bridge.complete()
    await Promise.race([app.close().catch(() => undefined), sleep(5_000)])
    await bridge.close()
    await rm(root, { recursive: true, force: true })
  }
}

async function waitUntil(
  what: string,
  predicate: () => boolean,
  evidence: () => string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline)
      throw new Error(`Timed out waiting for ${what}\n${evidence()}`)
    await sleep(10)
  }
}

/** What a failed wait shows: every run's status, the queue, and what the Bridge received. */
function evidenceOf({ app, bridge }: Conversation): () => string {
  return () =>
    JSON.stringify({
      runs: app.state().runs.map(({ id, status, error }) => ({ id, status, error })),
      queued: createApplicationUiController(app).view().queue,
      sessions: bridge.sessions.length,
      turns: bridge.requests.map(({ runId, sessionId }) => ({ runId, sessionId })),
      steers: bridge.steers.map(({ message }) => message),
    })
}

/** The first turn is over at Braid and only its background command is left. */
async function startJob(conversation: Conversation): Promise<string> {
  const { app } = conversation
  const send = app.send({
    operationId: 'operation-background-job-send',
    text: 'Run the whole suite in the background.',
  })
  await send.admissionReady
  await waitUntil(
    'the end of the first answer at Braid',
    () => heartbeats(app) > 0,
    evidenceOf(conversation),
  )
  return send.runId
}

function heartbeats(app: BraidApplication): number {
  return app
    .events()
    .filter(
      ({ event }) =>
        event.kind === 'run.provider.event' && event.envelope.event.type === 'tool-heartbeat',
    ).length
}

test('a message sent while only a background job holds the run open is answered in that session, and the job goes on', {
  timeout: 60_000,
}, async () => {
  const runner = new RunnerWithJob()
  await withConversation({ nativeRunner: runner.play }, async (conversation) => {
    const { app, bridge } = conversation
    const evidence = evidenceOf(conversation)
    const recording = new FlowRecording(
      'background-job',
      process.env.BRAID_BACKGROUND_JOB_CAPTURE_ROOT,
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
      nextOperationId: () => `operation-background-job-${++operation}`,
    })
    const done = view.start()
    const screen = () => terminal.getViewport().join('\n')
    const type = async (text: string) => {
      terminal.sendInput(text)
      await waitUntil('the typed text', () => view.editor.getText() === text, screen)
      terminal.sendInput('\r')
    }
    try {
      await type('Run the whole suite in the background.')
      await waitUntil('the first answer', () => screen().includes(FIRST_ANSWER), screen)
      await waitUntil('the end of the first answer', () => heartbeats(app) > 0, evidence)
      await recording.frame('only-the-job-is-left')

      await type('Stop at the first failure.')
      await waitUntil('the message at the runner', () => runner.taken.length === 1, evidence)
      runner.answer('It stops at the first failure now.')
      await waitUntil(
        'the answer on the screen',
        () => screen().includes('It stops at the first failure now.'),
        screen,
      )
      await recording.frame('answered-while-the-job-runs')

      // The runner took the exact words, once, in the run and the session it already had.
      assert.deepEqual(runner.taken, ['Stop at the first failure.'])
      assert.equal(bridge.requests.length, 1, evidence())
      assert.equal(bridge.sessions.length, 1, evidence())
      assert.equal(bridge.steers[0]?.run.runId, bridge.requests[0]?.runId)
      assert.equal(bridge.steers[0]?.sessionId, bridge.requests[0]?.sessionId)
      // The job lives on: nothing was stopped, and the run is still open.
      assert.equal(bridge.cancellations.length, 0)
      assert.equal(bridge.closedSessions.length, 0)
      const [run, ...others] = app.state().runs
      assert.equal(others.length, 0, evidence())
      assert.ok(run !== undefined && isLiveRunStatus(run.status), evidence())
      // The person reads their own message where the runner took it, before its answer.
      await waitUntil('the empty queue', () => app.state().queuedInputs.length === 0, evidence)
      await waitUntil('the drawn screen', () => !/queued \d+\./u.test(screen()), screen)
      const asked = screen().indexOf('› Stop at the first failure.')
      assert.ok(asked >= 0, screen())
      assert.ok(screen().indexOf(FIRST_ANSWER) < asked, screen())
      assert.ok(asked < screen().indexOf('It stops at the first failure now.'), screen())
      await recording.finish('A message while a job runs in the background')
    } finally {
      view.stop()
      await done
    }
  })
})

test('the runner gets a waiting message exactly as it was typed, now or in the next turn, and the journal keeps it masked', {
  timeout: 60_000,
}, async () => {
  const runner = new RunnerWithJob()
  await withConversation({ nativeRunner: runner.play }, async (conversation) => {
    const { app, bridge } = conversation
    const evidence = evidenceOf(conversation)
    const runId = await startJob(conversation)
    const controller = createApplicationUiController(app)
    const secret = 'heron-4471'
    const attachments = [{ type: 'file' as const, path: `/tmp/notes token=${secret}.md` }]
    const typed = `Use key: ${secret} at https://user:${secret}@example.test/login`
    const first = {
      type: 'queue' as const,
      operationId: 'operation-exact',
      text: typed,
      attachments,
      runId,
    }
    const queued = await controller.dispatch(first)
    assert.equal(queued.kind, 'accepted', JSON.stringify(queued))
    await waitUntil('the message at the runner', () => runner.taken.length === 1, evidence)
    const exact = turnTranscriptText(typed, attachments)
    assert.deepEqual(runner.taken, [exact])
    await waitUntil('the empty queue', () => app.state().queuedInputs.length === 0, evidence)

    // The same operation is recognized. Another secret in it is other input, though both read the
    // same once they are masked.
    const again = await controller.dispatch(first)
    assert.equal(again.kind === 'accepted' && again.replayed, true, JSON.stringify(again))
    const other = await controller.dispatch({ ...first, text: typed.replace(secret, 'crane-9032') })
    assert.equal(other.kind === 'error' && other.code, 'OPERATION_CONFLICT', JSON.stringify(other))
    assert.equal(runner.taken.length, 1)

    // The runner still answers the first message when it ends, so the next one starts a turn.
    app.queueInput({ operationId: 'operation-exact-next', text: `Now key: ${secret}`, runId })
    runner.say('Signed in.')
    runner.turn.settle()
    await waitUntil(
      'the answer in the next turn',
      () => app.state().runs[1]?.status === 'completed' && app.state().queuedInputs.length === 0,
      evidence,
    )
    assert.equal(runner.taken.length, 1)
    assert.ok(bridge.requests[1]?.rawBody.includes(`Now key: ${secret}`), evidence())

    assert.ok(!JSON.stringify([app.events(), app.state()]).includes(secret))
    // A digest of a short secret gives it away, so the journaled one covers the masked text.
    const steer = app
      .events()
      .map(({ event }) => event)
      .find((event) => event.kind === 'run.control.requested')
    assert.ok(steer?.kind === 'run.control.requested')
    assert.equal(
      steer.digest,
      canonicalDigest({
        control: 'steer',
        runId,
        providerSessionId: steer.binding?.providerSessionId ?? null,
        reason: null,
        text: redactSensitiveText(exact),
        cursor: null,
      }),
    )
  })
})

test('two messages sent while a background job runs reach the runner one at a time, in order', {
  timeout: 60_000,
}, async () => {
  const runner = new RunnerWithJob()
  await withConversation({ nativeRunner: runner.play }, async (conversation) => {
    const { app, bridge } = conversation
    const evidence = evidenceOf(conversation)
    const runId = await startJob(conversation)
    app.queueInput({ operationId: 'operation-first', text: 'First.', runId })
    app.queueInput({ operationId: 'operation-second', text: 'Second.', runId })
    await waitUntil('the first message at the runner', () => runner.taken.length > 0, evidence)
    // The runner works on the first message, so the second one waits as it does in any turn.
    await sleep(300)
    assert.deepEqual(runner.taken, ['First.'])
    runner.answer('Did the first.')
    await waitUntil('the second message at the runner', () => runner.taken.length > 1, evidence)
    runner.answer('Did the second.')
    // The command ends by itself: the runner says so in the same run, and only then it is over.
    runner.say('The suite passed.')
    runner.turn.settle()
    await waitUntil(
      'the end of the run',
      () => app.state().runs[0]?.status === 'completed',
      evidence,
    )
    assert.deepEqual(runner.taken, ['First.', 'Second.'])
    assert.equal(bridge.steers.length, 2)
    assert.equal(bridge.requests.length, 1, evidence())
    assert.equal(bridge.sessions.length, 1)
    assert.equal(app.state().queuedInputs.length, 0)
    assert.equal(app.state().runs.length, 1)
    // The finished turn reads as it went: each message where the runner took it, each answer once.
    assert.deepEqual(
      app
        .state()
        .messages.at(-1)
        ?.parts.filter((part) => part.kind !== 'tool-call' && part.kind !== 'tool-result')
        .map((part) => part.text),
      [FIRST_ANSWER, 'First.', 'Did the first.', 'Second.', 'Did the second.', 'The suite passed.'],
    )
  })
})

test('a message that meets the end of the job is answered once, in the same session, whichever came first', {
  timeout: 60_000,
}, async () => {
  // The runner takes the message, and the command ends before it has said a word about it.
  const taking: RunnerWithJob = new RunnerWithJob(() => {
    taking.say('The suite passed, and it will stop at the first failure.')
    taking.turn.settle()
  })
  await withConversation({ nativeRunner: taking.play }, async (conversation) => {
    const { app, bridge } = conversation
    const evidence = evidenceOf(conversation)
    const runId = await startJob(conversation)
    app.queueInput({ operationId: 'operation-taken', text: 'Stop at the first failure.', runId })
    await waitUntil(
      'the end of the run',
      () => app.state().runs[0]?.status === 'completed' && app.state().queuedInputs.length === 0,
      evidence,
    )
    await sleep(300)
    assert.deepEqual(taking.taken, ['Stop at the first failure.'])
    assert.equal(bridge.requests.length, 1, evidence())
    assert.equal(app.state().runs.length, 1, evidence())
  })

  // The command ended, and Braid has not read that yet when the person sends the message.
  const ended = new RunnerWithJob()
  await withConversation({ nativeRunner: ended.play }, async (conversation) => {
    const { app, bridge } = conversation
    const evidence = evidenceOf(conversation)
    const runId = await startJob(conversation)
    ended.turn.settle()
    app.queueInput({ operationId: 'operation-late', text: 'Stop at the first failure.', runId })
    await waitUntil(
      'the answer in the next turn',
      () => app.state().runs[1]?.status === 'completed' && app.state().queuedInputs.length === 0,
      evidence,
    )
    assert.deepEqual(ended.taken, [])
    assert.equal(bridge.requests.length, 2, evidence())
    assert.equal(bridge.sessions.length, 1, evidence())
    assert.equal(bridge.requests[1]?.sessionId, bridge.requests[0]?.sessionId)
    assert.match(bridge.requests[1]?.rawBody ?? '', /Stop at the first failure\./u)
    assert.equal(app.state().runs.length, 2, evidence())
  })
})

test('a message the runner refuses while its job runs stays queued, says why, and goes when the job ends', {
  timeout: 60_000,
}, async () => {
  const runner = new RunnerWithJob()
  await withConversation(
    { nativeRunner: runner.play, refuseSteers: true },
    async (conversation) => {
      const { app, bridge } = conversation
      const evidence = evidenceOf(conversation)
      const runId = await startJob(conversation)
      app.queueInput({ operationId: 'operation-refused', text: 'Stop now.', runId })
      await waitUntil(
        'the refusal at Braid',
        () =>
          app
            .events()
            .some(
              ({ event }) =>
                event.kind === 'run.control.acknowledged' && event.outcome === 'rejected',
            ),
        evidence,
      )
      const [queued] = createApplicationUiController(app).view().queue ?? []
      assert.equal(queued?.text, 'Stop now.')
      assert.match(
        JSON.stringify(queued),
        /the runner has not taken it yet; Bash has run in the background since \d\d:\d\d UTC/u,
      )
      runner.wait()
      runner.say('The suite passed.')
      runner.turn.settle()
      await waitUntil(
        'the answer in the next turn',
        () => app.state().runs[1]?.status === 'completed' && app.state().queuedInputs.length === 0,
        evidence,
      )
      assert.deepEqual(runner.taken, [])
      assert.equal(bridge.sessions.length, 1, evidence())
      assert.equal(bridge.requests[1]?.sessionId, bridge.requests[0]?.sessionId)
    },
  )
})

for (const { fault, title, taken, turns } of [
  {
    fault: 'first-answer',
    title: 'a message whose answer was lost is found at the runner and not sent again',
    taken: ['Stop at the first failure.'],
    turns: [/Then read the log\./u],
  },
  {
    fault: 'never-arrives',
    title:
      'a message that never reached the Bridge is sent when the run ends, without asking the person',
    taken: [],
    turns: [/Stop at the first failure\./u, /Then read the log\./u],
  },
  {
    fault: 'every-answer',
    title: 'a message nobody can say anything about is not sent again, and the person reads why',
    taken: ['Stop at the first failure.'],
    turns: [/Then read the log\./u],
  },
] as const)
  test(title, { timeout: 60_000 }, async () => {
    const runner = new RunnerWithJob()
    await withConversation(
      { nativeRunner: runner.play, steerFault: fault },
      async (conversation) => {
        const { app, bridge } = conversation
        const evidence = evidenceOf(conversation)
        const runId = await startJob(conversation)
        const first = { operationId: 'operation-first', text: 'Stop at the first failure.', runId }
        app.queueInput(first)
        await waitUntil(
          'the lost answer at Braid',
          () =>
            app
              .events()
              .some(
                ({ event }) =>
                  event.kind === 'run.control.acknowledged' && event.outcome === 'unknown',
              ),
          evidence,
        )
        runner.say('The suite passed.')
        runner.turn.settle()
        app.queueInput({ operationId: 'operation-behind', text: 'Then read the log.', runId })
        await waitUntil(
          'the answer to the message behind it',
          () =>
            app.state().runs.length === turns.length + 1 &&
            app.state().runs.every(({ status }) => status === 'completed') &&
            app.state().queuedInputs.length === 0,
          evidence,
        )

        assert.deepEqual(runner.taken, taken, evidence())
        const sent = bridge.requests.slice(1).map(({ rawBody }) => rawBody)
        assert.equal(sent.length, turns.length, evidence())
        for (const [index, text] of turns.entries()) assert.match(sent[index] ?? 'no request', text)
        const parts = createApplicationUiController(app)
          .view()
          .messages.flatMap((message) => message.parts)
        const warnings = parts.filter((part) => part.kind === 'warning').map((part) => part.text)
        if (fault !== 'every-answer') assert.deepEqual(warnings, [])
        else {
          assert.equal(warnings.length, 1, JSON.stringify(warnings))
          assert.match(
            warnings[0] ?? 'no warning',
            /cannot tell whether this message reached the runner.+Check what the runner did.+\s+Stop at the first failure\./u,
          )
          const again = await createApplicationUiController(app).dispatch({
            type: 'queue',
            ...first,
          })
          assert.equal(
            again.kind === 'error' && again.code,
            'QUEUED_NOT_SENT',
            JSON.stringify(again),
          )
          assert.equal(bridge.requests.length, turns.length + 1, evidence())
        }
      },
    )
  })

test('a message whose connection was refused is sent as the next turn, without asking the runner or the person', {
  timeout: 60_000,
}, async () => {
  const runner = new RunnerWithJob()
  const refused: string[] = []
  await withConversation(
    { nativeRunner: runner.play },
    async (conversation) => {
      const { app, bridge } = conversation
      const evidence = evidenceOf(conversation)
      const runId = await startJob(conversation)
      app.queueInput({ operationId: 'operation-refused-connection', text: 'Stop now.', runId })
      await waitUntil('the refused connection', () => refused.length === 1, evidence)
      runner.say('The suite passed.')
      runner.turn.settle()
      await waitUntil(
        'the answer in the next turn',
        () => app.state().runs[1]?.status === 'completed' && app.state().queuedInputs.length === 0,
        evidence,
      )
      assert.deepEqual(refused, ['Stop now.'])
      assert.deepEqual(runner.taken, [])
      assert.equal(bridge.requests.length, 2, evidence())
      assert.match(bridge.requests[1]?.rawBody ?? '', /Stop now\./u)
      const parts = createApplicationUiController(app)
        .view()
        .messages.flatMap((message) => message.parts)
      assert.deepEqual(
        parts.filter((part) => part.kind === 'warning'),
        [],
      )
    },
    {
      steerRun: async ({ text }) => {
        refused.push(text)
        // Port 2 of this host has no listener, so this is the error a stopped Bridge gives.
        await fetch('http://127.0.0.1:2/')
        throw new Error('port 2 answered')
      },
    },
  )
})

test('a message that waits behind a background job never ends the run, not even when the job goes quiet', {
  timeout: 60_000,
}, async () => {
  const hungLimitMs = 1_500
  const runner = new RunnerWithJob()
  await withConversation(
    { nativeRunner: runner.play, refuseSteers: true },
    async (conversation) => {
      const { app, bridge } = conversation
      const evidence = evidenceOf(conversation)
      const runId = await startJob(conversation)
      app.queueInput({ operationId: 'operation-behind-the-job', text: 'Stop now.', runId })
      const stillWaits = () => {
        const [run] = app.state().runs
        assert.ok(run !== undefined && isLiveRunStatus(run.status), evidence())
        assert.equal(bridge.cancellations.length, 0, evidence())
        assert.equal(bridge.requests.length, 1, evidence())
        assert.equal(app.state().queuedInputs.length, 1, evidence())
      }
      // The job reports itself for two limits, and then says nothing for two more.
      for (let beat = 0; beat < 6; beat += 1) {
        await sleep(hungLimitMs / 3)
        runner.wait()
      }
      stillWaits()
      await sleep(hungLimitMs * 2)
      stillWaits()

      runner.say('The suite passed.')
      runner.turn.settle()
      await waitUntil(
        'the answer in the next turn',
        () => app.state().runs[1]?.status === 'completed' && app.state().queuedInputs.length === 0,
        evidence,
      )
      assert.equal(app.state().runs[0]?.status, 'completed', evidence())
      assert.equal(bridge.sessions.length, 1, evidence())
      assert.equal(bridge.requests[1]?.sessionId, bridge.requests[0]?.sessionId)
      assert.equal(bridge.cancellations.length, 0, evidence())
    },
    // A silence of `hungLimitMs` with a message waiting is a hang.
    { hungLimitMs, streamIdleMs: 250 },
  )
})
