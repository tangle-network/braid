import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import {
  type InteractionRequest,
  type InteractionResponse,
  permissionAnswerSpec,
} from '@tangle-network/agent-interface'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import {
  type ApplicationUiController,
  createApplicationUiController,
} from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import {
  createBraidApplication,
  createDurableBraidApplication,
  DETERMINISTIC_PROFILE,
} from '../src/app/composition.js'
import {
  createInteractionRequest,
  rebindInteractionRequest,
} from '../src/app/interaction-request.js'
import { MemoryJournal } from '../src/app/journal.js'
import type { BraidRuntimeEvent, RuntimeEventEnvelope } from '../src/domain/runtime-events.js'
import { type Clock, FixedClock, SystemClock } from '../src/ports/clock.js'
import { DEFAULT_RUN_CAPABILITIES, type ExecutionPort } from '../src/ports/execution.js'
import { SequenceIds } from '../src/ports/ids.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { RecordingTerminal } from './support/recording-terminal.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'
import type { VirtualTerminal } from './support/virtual-terminal.js'

const NOW = '2026-10-15T00:00:00.000Z'
const ALT_2 = '\u001b2'
const ALT_P = '\u001bp'
const DOWN = '\u001b[B'
const ESCAPE = '\u001b'
const SIZES = [
  [40, 12],
  [80, 24],
  [120, 40],
  [200, 60],
] as const
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'aborted', 'expired'])

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 30_000) {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Writes the final frame and recording when the capture script asks for evidence. */
async function writeCapture(terminal: RecordingTerminal, name: string, title: string) {
  const root = process.env.BRAID_INTERACTION_CAPTURE_ROOT
  if (!root) return
  await mkdir(root, { recursive: true })
  const frame = terminal.getViewport().join('\n')
  await writeFile(join(root, `${name}.txt`), `${frame.replace(/[ \t]+$/gmu, '')}\n`)
  await writeFile(join(root, `${name}.cast`), terminal.cast(title))
}

function binding(id: string) {
  return {
    runId: 'run-provider-close',
    provider: 'opencode',
    environmentId: 'environment-provider-close',
    sessionId: 'session-provider-close',
    executionId: 'run-provider-close',
    interactionId: id,
  }
}

/** The sidecar's opencode permission: a grant select plus optional feedback. */
function permissionForm(id: string, timeoutMs?: number): InteractionRequest {
  return createInteractionRequest({
    id,
    kind: 'permission',
    title: 'Permission: bash',
    answerSpec: permissionAnswerSpec({ responseScopes: ['interaction'] }),
    responseScopes: ['interaction'],
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    binding: binding(id),
  })
}

/** CLI Bridge's Pi permission: the grant select alone. */
function permissionSelect(id: string): InteractionRequest {
  return createInteractionRequest({
    id,
    kind: 'permission',
    title: 'Permission: bash',
    answerSpec: permissionAnswerSpec({ allowFeedback: false, responseScopes: ['interaction'] }),
    responseScopes: ['interaction'],
    binding: binding(id),
  })
}

function booleanQuestion(id: string): InteractionRequest {
  return createInteractionRequest({
    id,
    kind: 'question',
    title: 'Run the migration?',
    answerSpec: {
      fields: [{ type: 'boolean', name: 'continue', label: 'Continue', required: true }],
    },
    responseScopes: ['interaction'],
    binding: binding(id),
  })
}

function finalEvent(runId: string): BraidRuntimeEvent {
  return {
    type: 'final',
    task: { id: runId, intent: 'provider close' },
    status: 'completed',
    reason: 'completed',
    text: 'provider finished after the close',
    metadata: { tokenUsage: { input: 1, output: 1 } },
    timestamp: NOW,
  }
}

interface ClosingProviderOptions {
  readonly acknowledgement: 'accepted' | 'hang'
  /** Close the still-pending request instead of waiting for a recorded response. */
  readonly expire?: Promise<void>
}

/**
 * Behaves like the sidecar: after any delivered response it closes the request with
 * `interaction.cancel reason:"resolved"`, and only then finishes the run.
 */
function closingProvider(
  request: InteractionRequest,
  app: () => BraidApplication | undefined,
  options: ClosingProviderOptions,
) {
  const responses: InteractionResponse[] = []
  const recorded = () => {
    const status = app()?.state().runs.at(-1)?.interactions[0]?.status
    return status !== undefined && status !== 'pending' && status !== 'responding'
  }
  const execution: ExecutionPort = {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      yield {
        type: 'interaction',
        request: rebindInteractionRequest(request, {
          ...request.binding,
          runId: input.runId,
          executionId: input.runId,
        }),
      }
      if (options.expire !== undefined) {
        await options.expire
        yield { type: 'interaction.cancel', id: request.id, reason: 'timeout' }
        // The runner works on without an answer, so nothing waits on the person any more.
        await waitUntil(
          () => app()?.state().runs.at(-1)?.status === 'streaming' || input.signal.aborted,
          'the run to go on after its request timed out',
        )
      } else {
        await waitUntil(() => recorded() || input.signal.aborted, 'a recorded response')
        if (input.signal.aborted) return
        yield { type: 'interaction.cancel', id: request.id, reason: 'resolved' }
      }
      yield finalEvent(input.runId)
    },
    respondInteraction: async (input) => {
      responses.push(input.command.response)
      if (options.acknowledgement === 'hang') {
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) resolve()
          else input.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return {
          operationId: input.command.operationId,
          outcome: 'unknown' as const,
          detail: 'INTERACTION_RESPONSE_TIMEOUT',
        }
      }
      return { operationId: input.command.operationId, outcome: 'accepted' as const }
    },
  }
  return { execution, responses }
}

interface KeyboardFlow {
  readonly request: InteractionRequest
  readonly acknowledgement?: ClosingProviderOptions['acknowledgement']
  readonly expireWhenShown?: boolean
  readonly size?: readonly [columns: number, rows: number]
  readonly capture?: { readonly name: string; readonly title: string }
  readonly keys: (terminal: VirtualTerminal, controller: ApplicationUiController) => Promise<void>
}

async function runKeyboardFlow(flow: KeyboardFlow) {
  let app: BraidApplication | undefined
  const { promise: panelShown, resolve: expire } = Promise.withResolvers<void>()
  const provider = closingProvider(flow.request, () => app, {
    acknowledgement: flow.acknowledgement ?? 'accepted',
    ...(flow.expireWhenShown ? { expire: panelShown } : {}),
  })
  const created = createBraidApplication({
    fixture: 'deterministic',
    execution: provider.execution,
    interactionResponseTimeoutMs: 50,
  })
  app = created
  created.initialize('/workspace')
  const [columns, rows] = flow.size ?? [80, 24]
  const terminal = new RecordingTerminal(columns, rows)
  const controller = createApplicationUiController(created)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-provider-close-${++operation}`,
  })
  const done = view.start()
  try {
    terminal.sendInput('ask before running')
    terminal.sendInput('\r')
    await waitUntil(
      () => terminal.getViewport().join('\n').includes(flow.request.title),
      'the interaction panel',
    )
    await flow.keys(terminal, controller)
    expire()
    await waitUntil(
      () => TERMINAL_RUN_STATUSES.has(created.state().runs[0]?.status ?? ''),
      'a terminal run',
    )
    await created.whenDurable()
    await terminal.waitForRender()
    if (flow.capture !== undefined) {
      await waitUntil(
        () => terminal.getViewport().join('\n').includes('provider finished'),
        'the final provider frame',
      )
      await writeCapture(terminal, flow.capture.name, flow.capture.title)
    }
    const state = created.state()
    return {
      state,
      responses: provider.responses,
      storageFailure: created.storageFailure(),
      closes: created.events().filter((entry) => entry.event.kind === 'run.interaction.cancelled')
        .length,
      screen: terminal.getViewport().join('\n'),
    }
  } finally {
    expire()
    view.stop()
    await done
    await created.close()
  }
}

function assertSettled(
  result: Awaited<ReturnType<typeof runKeyboardFlow>>,
  status: string,
  responses: readonly Omit<InteractionResponse, 'id'>[],
) {
  assert.equal(result.storageFailure, undefined)
  assert.equal(result.state.runs[0]?.status, 'completed')
  assert.equal(result.state.runs[0]?.interactions[0]?.status, status)
  assert.deepEqual(
    result.responses.map(({ id: _id, ...response }) => response),
    responses,
  )
  assert.equal(result.closes, 1)
  assert.doesNotMatch(result.screen, /storage error/u)
}

test('a plan too large to show whole can only be cancelled', async () => {
  const lastStep = '\nLast step: delete the production database.'
  for (const [body, whole] of [
    [`${'Copy a table. '.repeat(850)}${lastStep}`, true],
    // As many characters, three bytes each: past the limit of a stored request.
    [`${'計'.repeat(12_000)}${lastStep}`, false],
  ] as const) {
    let app: BraidApplication | undefined
    const interaction = () => app?.state().runs.at(-1)?.interactions[0]
    const shown = () => interaction()?.request
    const delivered: InteractionResponse[] = []
    app = createBraidApplication({
      fixture: 'deterministic',
      execution: {
        capabilities: () => interactionResponseRunCapabilities(),
        async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
          yield {
            type: 'interaction',
            request: createInteractionRequest({
              id: 'interaction-long-plan',
              kind: 'plan',
              title: 'Approve the plan?',
              body,
              answerSpec: {
                fields: [{ type: 'boolean', name: 'approve', label: 'Approve', required: true }],
              },
              binding: {
                ...binding('interaction-long-plan'),
                runId: input.runId,
                executionId: input.runId,
              },
            }),
          }
          await waitUntil(
            () => (whole ? shown() : delivered[0]) !== undefined || input.signal.aborted,
            whole ? 'the request' : 'the cancel to reach the provider',
          )
          yield finalEvent(input.runId)
        },
        respondInteraction: async ({ command }) => {
          delivered.push(command.response)
          return { operationId: command.operationId, outcome: 'accepted' as const }
        },
      },
    })
    try {
      app.initialize('/workspace')
      const run = app.send({ operationId: 'operation-long-plan', text: 'plan the migration' })
      await waitUntil(() => shown() !== undefined, 'the request')
      const request = shown()
      if (whole) {
        assert.equal(request?.kind, 'plan')
        assert.equal(request?.body, body)
      } else {
        assert.equal(request?.kind, 'provider.invalid.interaction')
        assert.deepEqual(request?.allowedOutcomes, ['cancelled'])
        assert.match(request?.body ?? '', /too large to show whole/u)
        const interactionId = request?.id ?? ''
        const answer = (outcome: 'accepted' | 'cancelled') =>
          app?.respondInteraction({
            operationId: `operation-long-plan-${outcome}`,
            runId: run.runId,
            interactionId,
            response: { id: interactionId, outcome },
          })
        await assert.rejects(async () => answer('accepted'), {
          code: 'INVALID_INTERACTION_RESPONSE',
        })
        await (await answer('cancelled'))?.completion
        assert.deepEqual(delivered, [{ id: 'interaction-long-plan', outcome: 'cancelled' }])
        assert.equal(interaction()?.status, 'cancelled')
      }
      await run.completion
    } finally {
      await app.close()
    }
  }
})

for (const [columns, rows] of SIZES) {
  test(`alt+2 declines an opencode permission and the run finishes at ${columns}x${rows}`, async () => {
    const result = await runKeyboardFlow({
      request: permissionForm(`interaction-alt-2-${columns}`),
      size: [columns, rows],
      capture: {
        name: `${columns}x${rows}-decline-alt-2`,
        title: 'Decline a permission with alt+2; the provider closes it and the run completes',
      },
      keys: async (terminal) => terminal.sendInput(ALT_2),
    })
    assertSettled(result, 'declined', [{ outcome: 'declined' }])
    assert.match(result.screen, /provider finished/u)
  })
}

test('n declines a yes-or-no question and the run finishes after the provider close', async () => {
  const result = await runKeyboardFlow({
    request: booleanQuestion('interaction-n'),
    keys: async (terminal) => terminal.sendInput('n'),
  })
  assertSettled(result, 'declined', [{ outcome: 'declined' }])
})

test('/reject declines the pending permission and the run finishes after the provider close', async () => {
  const result = await runKeyboardFlow({
    request: permissionForm('interaction-reject-command'),
    keys: async (_terminal, controller) => {
      const dispatched = await controller.dispatch({
        type: 'run-command',
        command: 'reject',
        operationId: 'operation-reject-command',
        args: [],
      })
      assert.equal(dispatched.kind, 'accepted')
    },
  })
  assertSettled(result, 'declined', [{ outcome: 'declined' }])
})

test('a form deny answer resolves the permission and the run finishes after the provider close', async () => {
  const result = await runKeyboardFlow({
    request: permissionForm('interaction-form-deny'),
    keys: async (terminal) => {
      terminal.sendInput('{"grant":["deny"]}')
      terminal.sendInput('\r')
    },
  })
  assertSettled(result, 'resolved', [{ outcome: 'accepted', data: { grant: ['deny'] } }])
})

test('choosing Deny in a permission select sends a deny grant, never allow_once', async () => {
  const result = await runKeyboardFlow({
    request: permissionSelect('interaction-select-deny'),
    keys: async (terminal) => {
      terminal.sendInput(DOWN)
      await terminal.waitForRender()
      terminal.sendInput('\r')
    },
  })
  assertSettled(result, 'resolved', [{ outcome: 'accepted', data: { grant: ['deny'] } }])
})

test('Escape cancels the permission and the run finishes after the provider close', async () => {
  const result = await runKeyboardFlow({
    request: permissionForm('interaction-escape'),
    keys: async (terminal) => terminal.sendInput(ESCAPE),
  })
  assertSettled(result, 'cancelled', [{ outcome: 'cancelled' }])
})

test('an acknowledgement timeout stays unknown through the provider close and the run finishes', async () => {
  const result = await runKeyboardFlow({
    request: permissionForm('interaction-ack-timeout'),
    acknowledgement: 'hang',
    keys: async (terminal) => terminal.sendInput(ALT_2),
  })
  assertSettled(result, 'unknown', [{ outcome: 'declined' }])
  assert.equal(
    result.state.runs[0]?.interactions[0]?.responseOperation?.requestedOutcome,
    'declined',
  )
})

test('a request that times out at the provider is cancelled and the run finishes', async () => {
  const result = await runKeyboardFlow({
    request: permissionForm('interaction-request-timeout', 60_000),
    expireWhenShown: true,
    keys: async () => {},
  })
  assertSettled(result, 'cancelled', [])
})

test('restart and reconnect replay a provider close after a decline without a storage failure', async () => {
  const capabilities = {
    ...interactionResponseRunCapabilities(),
    streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
    sessions: { continue: true, messages: true },
    controls: { ...DEFAULT_RUN_CAPABILITIES.controls, status: true, recreate: true },
    events: { stableIdentity: true, sequence: true, cursor: true },
  }
  const request = permissionForm('interaction-restart-close')
  const envelopes = (runId: string): readonly RuntimeEventEnvelope[] => [
    {
      runId,
      eventId: 'provider-interaction',
      sequence: 1,
      cursor: 'cursor-1',
      receivedAt: NOW,
      event: {
        type: 'interaction',
        request: rebindInteractionRequest(request, {
          ...request.binding,
          runId,
          executionId: runId,
        }),
      },
    },
    {
      runId,
      eventId: 'provider-close',
      sequence: 2,
      cursor: 'cursor-2',
      receivedAt: NOW,
      event: { type: 'interaction.cancel', id: request.id, reason: 'resolved' },
    },
  ]
  const journal = new MemoryJournal(new FixedClock(NOW))
  let first: BraidApplication | undefined
  let closeDelivered = false
  let releaseFirst: (() => void) | undefined
  const firstApp = createBraidApplication({
    fixture: 'deterministic',
    journal,
    execution: {
      capabilities: () => capabilities,
      async *streamTurn(input): AsyncIterable<RuntimeEventEnvelope> {
        const [interaction, close] = envelopes(input.runId)
        if (interaction === undefined || close === undefined) return
        yield interaction
        await waitUntil(
          () => first?.state().runs[0]?.interactions[0]?.status === 'declined',
          'the recorded decline',
        )
        yield close
        closeDelivered = true
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
          if (input.signal.aborted) resolve()
          else input.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      respondInteraction: async (input) => ({
        operationId: input.command.operationId,
        outcome: 'accepted' as const,
      }),
    },
  })
  first = firstApp
  firstApp.initialize('/workspace')
  const send = firstApp.send({ operationId: 'operation-send-restart-close', text: 'ask' })
  await waitUntil(
    () => firstApp.state().runs[0]?.interactions[0]?.status === 'pending',
    'the pending permission',
  )
  const pending = firstApp.state().runs[0]?.interactions[0]
  assert(pending)
  const declined = await firstApp.respondInteraction({
    operationId: 'operation-restart-decline',
    runId: send.runId,
    interactionId: pending.request.id,
    response: { id: pending.request.id, outcome: 'declined' },
  })
  await declined.completion
  await waitUntil(() => closeDelivered, 'the provider close')
  await firstApp.whenDurable()
  assert.equal(firstApp.storageFailure(), undefined)
  assert.equal(firstApp.state().runs[0]?.lastProviderSequence, 2)

  const restartedJournal = new MemoryJournal(new FixedClock(NOW))
  for (const entry of journal.all()) restartedJournal.append(entry)
  let reconnects = 0
  const restarted = createBraidApplication({
    fixture: 'deterministic',
    journal: restartedJournal,
    execution: {
      capabilities: () => capabilities,
      async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {},
      async status(input) {
        return {
          runId: input.runId,
          status: 'unknown',
          detail: 'The retained execution has not produced an attributable status yet',
        }
      },
      reconnect: (input) => ({
        async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEventEnvelope> {
          reconnects += 1
          yield* envelopes(input.runId)
          yield {
            runId: input.runId,
            eventId: 'provider-final',
            sequence: 3,
            cursor: 'cursor-3',
            receivedAt: NOW,
            event: finalEvent(input.runId),
          }
        },
      }),
    },
  })
  try {
    restarted.initialize('/workspace')
    await restarted.whenDurable()
    assert.equal(restarted.state().runs[0]?.interactions[0]?.status, 'declined')
    const recovered = await restarted.reconnectRun({
      operationId: 'operation-restart-reconnect',
      runId: send.runId,
    })
    assert.equal(reconnects, 1)
    assert.equal(restarted.storageFailure(), undefined)
    assert.equal(recovered.runs[0]?.status, 'completed')
    assert.equal(recovered.runs[0]?.interactions[0]?.status, 'declined')
    assert.equal(
      restarted.events().filter((entry) => entry.event.kind === 'run.interaction.cancelled').length,
      1,
    )
  } finally {
    releaseFirst?.()
    await send.completion.catch(() => undefined)
    await firstApp.close()
    await restarted.close()
  }
})

/** Closes a request it never made, which the reducer refuses, then sends nothing else. */
function refusedEventProvider(held: Promise<void>): ExecutionPort {
  return {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {
      yield { type: 'text_delta', text: 'Checking the workspace before running bash.' }
      yield { type: 'interaction.cancel', id: 'interaction-never-requested', reason: 'resolved' }
      // Nothing else repaints the frame: only the latch notification can show the failure.
      await held
    },
  }
}

test('a refused provider event never reaches the encrypted journal, so reopening needs no migration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-refused-event-'))
  const workspace = join(root, 'workspace')
  const path = join(root, 'braid.sqlite')
  const keyPath = join(root, 'database.key')
  const credentialStore = new MemoryCredentialStore()
  try {
    await mkdir(workspace)
    await writeFile(keyPath, randomBytes(32), { mode: 0o600 })
    const databaseKeySource = { type: 'file' as const, path: keyPath, workspaceRoot: workspace }
    const open = (execution: ExecutionPort) =>
      createDurableBraidApplication({
        path,
        storageRoot: root,
        workspaceRoot: workspace,
        databaseKeySource,
        credentialStore,
        profile: DETERMINISTIC_PROFILE,
        ids: new SequenceIds(),
        execution,
      })
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = await open(refusedEventProvider(held))
    try {
      first.app.initialize(workspace)
      await first.app.whenDurable()
      const send = first.app.send({ operationId: 'operation-refused-event', text: 'ask' })
      await waitUntil(() => first.app.storageFailure() !== undefined, 'the latched failure')
      const failure = first.app.storageFailure() ?? ''
      assert.match(failure, /Interaction interaction-[0-9a-f]+ is unknown/u)
      // The latched failure is the error's message alone: the terminal shows it and the refusal
      // it raises carries it, so neither may carry a stack.
      assert.doesNotMatch(failure, /\s\|\s|\bat .+:\d+:\d+/u, failure)
      release()
      await Promise.race([
        send.completion.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ])
    } finally {
      release()
      await first.storage.close()
    }

    const reopened = await open({ async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {} })
    try {
      await reopened.app.whenDurable()
      const kinds = (await reopened.storage.events()).map((entry) => entry.kind)
      assert.equal(reopened.app.storageFailure(), undefined)
      assert.ok(kinds.includes('run.text.delta'), kinds.join(', '))
      assert.equal(kinds.includes('run.interaction.cancelled'), false, kinds.join(', '))
    } finally {
      await reopened.storage.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const [columns, rows] of SIZES) {
  test(`a refused event renders the storage-failure frame at ${columns}x${rows}`, async () => {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const app = createBraidApplication({
      fixture: 'deterministic',
      execution: refusedEventProvider(held),
    })
    app.initialize('/workspace')
    const terminal = new RecordingTerminal(columns, rows)
    const view = new BraidTerminalApp({
      controller: createApplicationUiController(app),
      tui: new TuiMainScreen(terminal),
      theme: createBraidTheme(false),
      workspace: '/workspace',
      nextOperationId: () => `operation-storage-failure-${columns}`,
    })
    const done = view.start()
    try {
      terminal.sendInput('ask twice')
      terminal.sendInput('\r')
      await waitUntil(() => app.storageFailure() !== undefined, 'the latched failure')
      await waitUntil(
        () => terminal.getViewport().join('\n').includes('storage error'),
        'the storage-failure frame',
      )
      const frame = terminal.getViewport().join('\n')
      assert.match(app.storageFailure() ?? '', /Interaction interaction-[0-9a-f]+ is unknown/u)
      assert.match(frame, /storage error/u)
      await writeCapture(
        terminal,
        `${columns}x${rows}-storage-failure`,
        'A refused provider event latches Braid read-only and shows the storage failure',
      )
    } finally {
      release()
      view.stop()
      await done
      await app.close().catch(() => undefined)
    }
  })
}

/**
 * LIVE-07 multirun at 48da449: run A's opencode permission opened while branch B's prompt was being
 * typed in a second conversation, took 547 of its 870 characters, and expired. The next permission
 * arrived 5m22s into the run with a 5m window and no provider occurredAt, so Braid counted its window
 * from the run start, refused the typed answer as expired, and run A waited it out too.
 * Now both permissions wait in the status line while B's draft is unsent, and open only on alt+p.
 */
async function backgroundPermissionFlow(
  open: (
    execution: ExecutionPort,
    clock: Clock,
  ) => Promise<{ app: BraidApplication; workspace: string }>,
  size: readonly [columns: number, rows: number] = [120, 40],
  capture?: string,
) {
  let app: BraidApplication | undefined
  const first = permissionForm('interaction-background-first')
  const windowMs = 5 * 60_000
  const second = permissionForm('interaction-background-second', windowMs)
  // Admit the run 5m22s ago. Move to the real wall clock when its second request arrives,
  // so both the real terminal countdown and the application see the full five-minute window.
  let currentClock: Clock = new FixedClock(new Date(Date.now() - windowMs - 22_000).toISOString())
  const clock: Clock = { now: () => currentClock.now() }
  let allowSecond!: () => void
  const firstNoticeRead = new Promise<void>((resolve) => {
    allowSecond = resolve
  })
  let raiseFirst = () => {}
  const firstRaised = new Promise<void>((resolve) => {
    raiseFirst = resolve
  })
  // Braid rebinds each request to its own interaction id, so the requests are found by arrival order.
  const status = (index: number) => app?.state().runs[0]?.interactions[index]?.status
  const responses: InteractionResponse[] = []
  const bound = (request: InteractionRequest, runId: string) =>
    rebindInteractionRequest(request, { ...request.binding, runId, executionId: runId })
  const execution: ExecutionPort = {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      await firstRaised
      yield { type: 'interaction', request: bound(first, input.runId) }
      await firstNoticeRead
      currentClock = new SystemClock()
      yield { type: 'interaction.cancel', id: first.id, reason: 'timeout' }
      yield { type: 'interaction', request: bound(second, input.runId) }
      await waitUntil(
        () => !['pending', 'responding', undefined].includes(status(1)) || input.signal.aborted,
        'a recorded response to the second permission',
      )
      if (input.signal.aborted) return
      yield { type: 'interaction.cancel', id: second.id, reason: 'resolved' }
      yield finalEvent(input.runId)
    },
    respondInteraction: async (input) => {
      responses.push(input.command.response)
      return { operationId: input.command.operationId, outcome: 'accepted' as const }
    },
  }
  const opened = await open(execution, clock)
  const created = opened.app
  app = created
  created.initialize(opened.workspace)
  await created.whenDurable()
  const terminal = new RecordingTerminal(size[0], size[1])
  const controller = createApplicationUiController(created)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: opened.workspace,
    nextOperationId: () => `operation-background-permission-${++operation}`,
  })
  const done = view.start()
  try {
    terminal.sendInput('branch A prompt')
    terminal.sendInput('\r')
    await waitUntil(() => created.state().runs.length === 1, 'run A')
    terminal.sendInput('/new Second conversation')
    terminal.sendInput('\r')
    await waitUntil(() => created.state().conversations.length === 2, 'conversation B')
    const prompt = 'Use the current working directory. Write exactly MARKER_B to marker.txt.'
    terminal.sendInput(prompt.slice(0, 30))
    await terminal.waitForRender()
    raiseFirst()
    await waitUntil(() => status(0) === 'pending', 'the first permission')
    const notice = 'permission waiting · alt+p'
    await waitUntil(
      () => terminal.getViewport().join('\n').includes(notice),
      'the waiting permission notice',
    )
    // The rest of branch B's prompt stays in B's composer instead of landing in a form.
    terminal.sendInput(prompt.slice(30))
    await terminal.waitForRender()
    assert.equal(view.editor.getText(), prompt)
    allowSecond()
    await waitUntil(() => status(1) === 'pending', 'the second permission')
    const run = created.state().runs[0]
    const received = run?.interactions[1]
    assert.ok(run?.startedAt && received?.receivedAt)
    assert.equal(received.source.occurredAt, undefined)
    assert.ok(
      Date.parse(received.receivedAt) - Date.parse(run.startedAt) > windowMs,
      'the second request arrived after a response window measured from run start would have expired',
    )
    await waitUntil(
      () => terminal.getViewport().join('\n').includes(notice),
      'the second waiting permission notice',
    )
    assert.equal(view.editor.getText(), prompt)
    if (capture !== undefined)
      await writeCapture(
        terminal,
        `${capture}-pending`,
        "A background run's permission waits in the status line while conversation B's draft stays intact",
      )
    // A run awaiting a permission reads as waiting, not unknown: the work strip and run views fell
    // through to unknown for running, waiting and prepared runs, as LIVE-07 at 29a4bf4 showed.
    await waitUntil(() => created.state().runs[0]?.status === 'waiting', 'the waiting run')
    assert.equal(
      controller.view().runs.find((run) => run.id === created.state().runs[0]?.id)?.status,
      'waiting',
    )
    terminal.sendInput(ALT_P)
    await waitUntil(
      () => terminal.getViewport().join('\n').includes(second.title),
      'the second permission form',
    )
    await terminal.waitForRender()
    terminal.sendInput('{"grant":["allow_once"]}')
    terminal.sendInput('\r')
    await waitUntil(() => responses.length === 1, 'the typed answer at the provider').catch(
      (error: unknown) => {
        const run = created.state().runs[0]
        const detail = JSON.stringify({
          startedAt: run?.startedAt,
          interactions: run?.interactions.map((item) => ({
            status: item.status,
            source: item.source,
            receivedAt: item.receivedAt,
            timeoutMs: item.request.timeoutMs,
          })),
          screen: terminal.getViewport().join('\n').replace(/\s+/gu, ' ').slice(0, 1_500),
        })
        throw new Error(`${String(error)} ${detail}`)
      },
    )
    assert.deepEqual(
      responses.map(({ id: _id, ...response }) => response),
      [{ outcome: 'accepted', data: { grant: ['allow_once'] } }],
    )
    await waitUntil(
      () => TERMINAL_RUN_STATUSES.has(created.state().runs[0]?.status ?? ''),
      'a terminal run',
    )
    assert.equal(created.state().runs[0]?.status, 'completed')
    assert.equal(created.storageFailure(), undefined)
    // Only the explicit alt+p opened a form, and closing it handed B's draft back unchanged.
    assert.equal(view.editor.getText(), prompt)
    await terminal.waitForRender()
    assert.doesNotMatch(terminal.getViewport().join('\n'), /permission waiting/u)
    if (capture !== undefined)
      await writeCapture(
        terminal,
        `${capture}-answered`,
        'The permission opened on alt+p, was answered, and conversation B keeps its unsent draft',
      )
    const receivedAt = created.state().runs[0]?.interactions.map((item) => item.receivedAt) ?? []
    assert.equal(receivedAt.length, 2)
    for (const value of receivedAt)
      assert.ok(value !== undefined && Number.isFinite(Date.parse(value)))
    return receivedAt
  } finally {
    raiseFirst()
    allowSecond()
    view.stop()
    await done
    await created.close()
  }
}

for (const [columns, rows] of SIZES) {
  test(`a background run permission waits for alt+p and keeps the unsent draft at ${columns}x${rows}`, {
    timeout: 120_000,
  }, async () => {
    await backgroundPermissionFlow(
      async (execution, clock) => ({
        app: createBraidApplication({
          fixture: 'deterministic',
          execution,
          clock,
        }),
        workspace: '/workspace',
      }),
      [columns, rows],
      `${columns}x${rows}-background-permission`,
    )
  })
}

test('a background run permission answer reaches the provider through the durable journal', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-background-permission-'))
  const workspace = join(root, 'workspace')
  const keyPath = join(root, 'database.key')
  const credentialStore = new MemoryCredentialStore()
  const open = (execution: ExecutionPort, clock: Clock = new SystemClock()) =>
    createDurableBraidApplication({
      path: join(root, 'braid.sqlite'),
      storageRoot: root,
      workspaceRoot: workspace,
      databaseKeySource: { type: 'file' as const, path: keyPath, workspaceRoot: workspace },
      credentialStore,
      profile: DETERMINISTIC_PROFILE,
      ids: new SequenceIds(),
      execution,
      clock,
    })
  try {
    await mkdir(workspace)
    await writeFile(keyPath, randomBytes(32), { mode: 0o600 })
    let first: Awaited<ReturnType<typeof open>> | undefined
    let recorded: readonly (string | undefined)[]
    try {
      recorded = await backgroundPermissionFlow(async (execution, clock) => {
        first = await open(execution, clock)
        return { app: first.app, workspace }
      })
    } finally {
      await first?.storage.close()
    }
    // Replay rebuilds each window start from the journaled provider receipt time.
    const reopened = await open({ async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {} })
    try {
      reopened.app.initialize(workspace)
      await reopened.app.whenDurable()
      assert.equal(reopened.app.storageFailure(), undefined)
      assert.deepEqual(
        reopened.app.state().runs[0]?.interactions.map((item) => item.receivedAt),
        recorded,
      )
    } finally {
      await reopened.storage.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
