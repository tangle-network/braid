import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CombinedAutocompleteProvider,
  Editor,
  TuiMainScreen,
  visibleWidth,
} from '@earendil-works/pi-tui'
import {
  defineAgentProfile,
  type InteractionRequestMaterial,
} from '@tangle-network/agent-interface'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { MAX_VISIBLE_RUNS } from '../src/adapters/tui/ui-projection.js'
import { createBraidApplication } from '../src/app/composition.js'
import {
  createInteractionRequest,
  rebindInteractionRequest,
} from '../src/app/interaction-request.js'
import { MemoryJournal } from '../src/app/journal.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import { type Clock, FixedClock } from '../src/ports/clock.js'
import { DEFAULT_RUN_CAPABILITIES, type ExecutionPort } from '../src/ports/execution.js'
import { SequenceIds } from '../src/ports/ids.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { heldFixtureExecution } from './support/held-fixture.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'
import { VirtualTerminal } from './support/virtual-terminal.js'

const SIZES = [
  [40, 12],
  [80, 24],
  [120, 40],
  [200, 60],
] as const

async function waitUntil(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for terminal input')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function startSteeringTerminal(queue = false): Promise<{
  readonly app: ReturnType<typeof createBraidApplication>
  readonly terminal: VirtualTerminal
  readonly view: BraidTerminalApp
  readonly done: Promise<void>
  readonly calls: {
    send: number
    queue: number
    steer: number
    readonly steerTexts: string[]
  }
}> {
  let releaseStream: (() => void) | undefined
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      controls: { ...DEFAULT_RUN_CAPABILITIES.controls, queue, steer: true },
    }),
    async *streamTurn(input): AsyncIterable<never> {
      await new Promise<void>((resolve) => {
        releaseStream = resolve
        if (input.signal.aborted) resolve()
        else input.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield* []
    },
    cancelRun: async (input) => {
      releaseStream?.()
      return { operationId: input.operationId, outcome: 'accepted' as const }
    },
    steerRun: async (input) => ({
      operationId: input.operationId,
      outcome: 'accepted' as const,
    }),
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const active = app.send({ operationId: 'op-steering-setup', text: 'keep this run active' })
  await active.admissionReady
  await waitUntil(() => app.state().activeRunId !== null)

  const calls = { send: 0, queue: 0, steer: 0, steerTexts: [] as string[] }
  const send = app.send.bind(app)
  app.send = (input) => {
    calls.send += 1
    return send(input)
  }
  const queueInput = app.queueInput.bind(app)
  app.queueInput = (input) => {
    calls.queue += 1
    return queueInput(input)
  }
  const steer = app.steer.bind(app)
  app.steer = async (input) => {
    calls.steer += 1
    calls.steerTexts.push(input.text)
    return steer(input)
  }

  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-steering-terminal-${++operation}`,
  })
  return { app, terminal, view, done: view.start(), calls }
}

function automationInteractionExecution(): {
  readonly execution: ExecutionPort
  readonly responses: () => number
} {
  const material: InteractionRequestMaterial = {
    id: 'interaction-terminal-automation',
    kind: 'question',
    title: 'Continue automatically?',
    answerSpec: {
      fields: [{ type: 'boolean', name: 'continue', label: 'Continue', required: true }],
    },
    responseScopes: ['interaction', 'session', 'persistent'],
    binding: {
      runId: 'run-terminal-automation',
      provider: 'test-provider',
      environmentId: 'environment-terminal-automation',
      sessionId: 'session-terminal-automation',
      executionId: 'run-terminal-automation',
      interactionId: 'interaction-terminal-automation',
    },
  }
  const request = createInteractionRequest(material)
  let responses = 0
  let release: (() => void) | undefined
  return {
    execution: {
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
        await new Promise<void>((resolve) => {
          release = resolve
        })
      },
      respondInteraction: async (input) => {
        responses += 1
        release?.()
        return { operationId: input.command.operationId, outcome: 'accepted' as const }
      },
    },
    responses: () => responses,
  }
}

test('/automate opens the keyboard rule manager instead of requiring JSON', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-automation-view-${++operation}`,
  })
  const done = view.start()
  try {
    terminal.sendInput('/automate')
    terminal.sendInput('\r')
    await waitUntil(() => /automation rules/iu.test(terminal.getViewport().join('\n')))
    const screen = terminal.getViewport().join('\n')
    assert.match(screen, /automation rules/iu)
    assert.match(screen, /No saved automation rules/iu)
    assert.match(screen, /pending request with Alt\+A/iu)
    assert.doesNotMatch(screen, /matching commands|ctrl\+n new/iu)
    assert.doesNotMatch(screen, /JSON object/iu)
  } finally {
    view.stop()
    await done
  }
})

test('Alt+A creates a session rule and answers the real pending interaction', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const provider = automationInteractionExecution()
  const app = createBraidApplication({ fixture: 'deterministic', execution: provider.execution })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-terminal-automation-${++operation}`,
  })
  const done = view.start()
  try {
    terminal.sendInput('ask for approval')
    terminal.sendInput('\r')
    await waitUntil(() => /Continue automatically\?/u.test(terminal.getViewport().join('\n')))
    terminal.sendInput('\u001ba')
    await waitUntil(() => /new automation rule/iu.test(terminal.getViewport().join('\n')))
    terminal.sendInput('\r')
    await waitUntil(() => /rule scope/iu.test(terminal.getViewport().join('\n')))
    terminal.sendInput('session')
    terminal.sendInput('\r')
    await waitUntil(() => provider.responses() === 1)

    assert.equal(app.state().rules[0]?.responseScope, 'session')
    assert.deepEqual(app.state().rules[0]?.answer, { continue: true })
    assert.equal(app.state().runs[0]?.interactions[0]?.status, 'resolved')
  } finally {
    view.stop()
    await done
  }
})

test('the real Braid root renders and sends at all four reference sizes', async () => {
  // 90x24 is the README recording size: standard layout, no wide rows.
  for (const [columns, rows] of [...SIZES, [90, 24] as const]) {
    const terminal = new VirtualTerminal(columns, rows)
    const tui = new TuiMainScreen(terminal)
    const app = createBraidApplication({ fixture: 'deterministic' })
    app.initialize('/workspace')
    const controller = createApplicationUiController(app)
    let operation = 0
    const view = new BraidTerminalApp({
      controller,
      tui,
      theme: createBraidTheme(false),
      workspace: '/workspace',
      nextOperationId: () => `op-${++operation}`,
    })
    const done = view.start()
    terminal.sendInput('hello Braid')
    terminal.sendInput('\r')
    await waitUntil(() => app.state().runs.length === 1)
    await app.waitForIdle()
    await terminal.waitForRender()

    const screen = terminal.getScrollBuffer().join('\n')
    assert.match(screen, /Braid starter/u)
    assert.match(screen, /hello\s+Braid/u)
    assert.match(screen, /Fixture response through pi/u)
    assert.equal(
      app.state().drafts.find((draft) => draft.branchId === app.state().branchId)?.text,
      '',
    )
    for (const line of terminal.getViewport()) assert.ok(visibleWidth(line) <= columns)

    // The status line names the profile, the agent by its product name and where it runs.
    const identityRow = terminal
      .getViewport()
      .find((line) => line.trimStart().startsWith('Braid starter'))
    assert.ok(identityRow, `${columns}x${rows} has no status line`)
    for (const bookkeeping of ['profile ', 'via ', 'backend', 'caps', '$', 'host ', 'runner '])
      assert.ok(
        !identityRow.includes(bookkeeping),
        `${columns}x${rows} status line shows ${JSON.stringify(bookkeeping)}: ${identityRow}`,
      )
    if (columns >= 60) assert.match(identityRow, /^Braid starter · Pi · local\b/u)

    view.stop()
    await done
  }
})

test('terminal suspension releases input and resumes the same composer state', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => 'operation-terminal-suspend',
  })
  const done = view.start()
  try {
    terminal.sendInput('before attach')
    assert.equal(view.editor.getText(), 'before attach')

    view.suspend()
    terminal.sendInput(' ignored')
    assert.equal(view.editor.getText(), 'before attach')

    view.resume()
    terminal.sendInput(' after')
    assert.equal(view.editor.getText(), 'before attach after')
    await terminal.waitForRender()
    assert.match(terminal.getViewport().join('\n'), /before attach after/u)
  } finally {
    view.stop()
    await done
    await app.close()
  }
})

test('composer fallback steers exactly once without queueing or sending', async () => {
  const harness = await startSteeringTerminal()
  try {
    await harness.terminal.waitForRender()
    assert.match(harness.terminal.getViewport().join('\n'), /› steer/u)
    harness.terminal.sendInput('correct course')
    harness.terminal.sendInput('\r')
    await waitUntil(() => harness.calls.steer === 1)
    await new Promise<void>((resolve) => setImmediate(resolve))

    assert.deepEqual(harness.calls.steerTexts, ['correct course'])
    assert.equal(harness.calls.send, 0)
    assert.equal(harness.calls.queue, 0)
  } finally {
    harness.view.stop()
    await harness.done
    await harness.app.close()
  }
})

test('/steer text uses the typed steer path exactly once without queueing or sending', async () => {
  const harness = await startSteeringTerminal()
  try {
    harness.terminal.sendInput('/steer focus on tests')
    harness.terminal.sendInput('\r')
    await waitUntil(() => harness.calls.steer === 1)
    await new Promise<void>((resolve) => setImmediate(resolve))

    assert.deepEqual(harness.calls.steerTexts, ['focus on tests'])
    assert.equal(harness.calls.send, 0)
    assert.equal(harness.calls.queue, 0)
  } finally {
    harness.view.stop()
    await harness.done
    await harness.app.close()
  }
})

test('/steer delivers quotes, backslashes and an apostrophe as they were typed', async () => {
  const typed = String.raw`don't edit "a  b" and run printf '%s\n' {"command":"ls"}`
  const harness = await startSteeringTerminal()
  try {
    harness.terminal.sendInput(`/steer ${typed}`)
    harness.terminal.sendInput('\r')
    await waitUntil(() => harness.calls.steer === 1)
    assert.deepEqual(harness.calls.steerTexts, [typed])
  } finally {
    harness.view.stop()
    await harness.done
    await harness.app.close()
  }
})

test('Alt+S changes an active composer from queue to steer', async () => {
  const harness = await startSteeringTerminal(true)
  try {
    await harness.terminal.waitForRender()
    assert.match(harness.terminal.getViewport().join('\n'), /› queue #1/u)
    harness.terminal.sendInput('\u001bs')
    await harness.terminal.waitForRender()
    assert.match(harness.terminal.getViewport().join('\n'), /› steer/u)

    harness.terminal.sendInput('change direction')
    harness.terminal.sendInput('\r')
    await waitUntil(() => harness.calls.steer === 1)
    assert.deepEqual(harness.calls.steerTexts, ['change direction'])
    assert.equal(harness.calls.queue, 0)
  } finally {
    harness.view.stop()
    await harness.done
    await harness.app.close()
  }
})

test('transcript navigation repaints the real terminal frame', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-history-frame-${++operation}`,
  })
  const done = view.start()
  const prompts = Array.from(
    { length: 8 },
    (_, index) => `history-frame-${String(index + 1).padStart(2, '0')}`,
  )

  for (const [index, prompt] of prompts.entries()) {
    terminal.sendInput(prompt)
    terminal.sendInput('\r')
    await waitUntil(() => app.state().runs.length === index + 1)
    await app.waitForIdle()
  }
  await terminal.waitForRender()
  assert.doesNotMatch(terminal.getViewport().join('\n'), /history-frame-01/u)

  terminal.sendInput('\u001b[1;3H')
  await terminal.waitForRender()
  assert.match(terminal.getViewport().join('\n'), /history-frame-01/u)

  terminal.sendInput('\u001b[1;3F')
  await terminal.waitForRender()
  assert.match(terminal.getViewport().join('\n'), /history-frame-08/u)

  view.stop()
  await done
})

test('the editor preserves Unicode, multiline paste, undo, completion, and cursor on resize', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const theme = createBraidTheme(false)
  const editor = new Editor(tui, theme.editor, { paddingX: 1 })
  editor.setAutocompleteProvider(
    new CombinedAutocompleteProvider(
      [
        { name: 'help', description: 'Keyboard and commands' },
        { name: 'quit', description: 'Close Braid' },
      ],
      '/workspace',
      null,
    ),
  )
  tui.addChild(editor)
  tui.setFocus(editor)
  tui.start()

  terminal.sendInput('ASCII 漢字 e\u0301 👩🏽‍💻')
  terminal.sendInput('\n')
  terminal.sendInput('\u001b[200~مرحبا\nsecond line\u001b[201~')
  assert.equal(editor.getExpandedText(), 'ASCII 漢字 é 👩🏽‍💻\nمرحبا\nsecond line')
  const cursorBeforeResize = editor.getCursor()
  for (const [columns, rows] of SIZES) {
    terminal.resize(columns, rows)
    editor.render(columns)
    assert.deepEqual(editor.getCursor(), cursorBeforeResize)
  }

  editor.setText('undo me')
  terminal.sendInput('!')
  terminal.sendInput('\u001f')
  assert.equal(editor.getText(), 'undo me')

  editor.setText('/he')
  let submitted = ''
  editor.onSubmit = (text) => {
    submitted = text
  }
  terminal.sendInput('\t')
  await waitUntil(() => editor.getText() === '/help' || editor.isShowingAutocomplete())
  terminal.sendInput('\r')
  assert.equal(submitted, '/help')
  assert.equal(editor.getText(), '')

  tui.stop()
})

test('the searchable command overlay restores editor focus after close', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  const controller = createApplicationUiController(app)
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => 'op-1',
  })
  const done = view.start()

  terminal.sendInput('\u0010')
  terminal.sendInput('q')
  await terminal.waitForRender()
  const overlay = terminal.getViewport().join('\n')
  assert.match(overlay, /\/quit/u)
  assert.doesNotMatch(overlay, /alt\+enter newline/u)
  terminal.sendInput('\u001b')
  await terminal.waitForRender()
  const restored = terminal.getViewport().join('\n')
  assert.match(restored, /Braid starter · Pi/u)
  assert.match(restored, /type \/ for commands/u)
  terminal.sendInput('focus restored')
  assert.equal(view.editor.getText(), 'focus restored')

  view.stop()
  await done
})

test('Ctrl+K exposes one five-row run switcher and updates the branch runner', async () => {
  const terminal = new VirtualTerminal(100, 30)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  const controller = createApplicationUiController(app)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-run-switcher-${++operation}`,
  })
  const done = view.start()

  terminal.sendInput('\u000b')
  await terminal.waitForRender()
  const switcher = terminal.getViewport().join('\n')
  assert.match(switcher, /Run configuration/u)
  for (const label of ['Profile', 'Connection', 'Runner', 'Model', 'Thinking']) {
    assert.match(switcher, new RegExp(`\\b${label}\\b`, 'u'))
  }
  assert.match(switcher, /enter to change · ←\/esc close/u)

  terminal.sendInput('\u001b[B')
  terminal.sendInput('\u001b[B')
  terminal.sendInput('\r')
  await terminal.waitForRender()
  assert.equal(view.editor.getText(), '/runner ')
  terminal.sendInput('codex')
  terminal.sendInput('\r')
  await waitUntil(
    () =>
      app.state().branches.find((branch) => branch.id === app.state().branchId)?.overrides
        .runner === 'codex',
  )
  assert.equal(controller.view().runner, 'codex')
  assert.equal(controller.view().runOverrides?.runner, 'codex')

  terminal.sendInput('\u000b')
  await terminal.waitForRender()
  assert.match(terminal.getViewport().join('\n'), /codex · branch override/u)
  terminal.sendInput('\u001b')

  view.stop()
  await done
})

test('global shortcuts cannot replace an open overlay or discard its query', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => 'op-overlay-focus',
  })
  const done = view.start()

  terminal.sendInput('\u0010')
  terminal.sendInput('quit')
  await terminal.waitForRender()
  terminal.sendInput('\u0007')
  await terminal.waitForRender()
  const screen = terminal.getViewport().join('\n')
  assert.match(screen, /Commands/u)
  assert.match(screen, /\/quit/u)
  assert.doesNotMatch(screen, /conversation graph/u)

  terminal.sendInput('\u001b')
  view.stop()
  await done
})

test('conversation commands work through the real terminal input path', async () => {
  const terminal = new VirtualTerminal(100, 30)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  const controller = createApplicationUiController(app)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-conversation-ui-${++operation}`,
  })
  const done = view.start()

  terminal.sendInput('/new Terminal workflow')
  terminal.sendInput('\r')
  await waitUntil(() => app.state().conversations.length === 2)
  assert.equal(
    app.state().conversations.find((conversation) => conversation.id === app.state().conversationId)
      ?.title,
    'Terminal workflow',
  )

  terminal.sendInput('message before branch')
  terminal.sendInput('\r')
  await waitUntil(() => app.state().runs.length === 1)
  await app.waitForIdle()
  const messageId = app.state().messages.find((message) => message.role === 'user')?.id
  assert(messageId)
  terminal.sendInput(`/branch ${messageId}`)
  terminal.sendInput('\r')
  await waitUntil(() => app.state().branches.length === 3)

  terminal.sendInput('/clone Terminal copy')
  terminal.sendInput('\r')
  await waitUntil(() => app.state().conversations.length === 3)
  assert.equal(
    app.state().conversations.find((conversation) => conversation.id === app.state().conversationId)
      ?.title,
    'Terminal copy',
  )

  terminal.sendInput('/fork')
  terminal.sendInput('\r')
  await waitUntil(() => controller.view().forkPreview !== undefined)
  await terminal.waitForRender()
  assert.match(terminal.getViewport().join('\n'), /fork preview/iu)
  terminal.sendInput('\u001b')

  terminal.sendInput('/export markdown')
  terminal.sendInput('\r')
  await waitUntil(() => controller.view().notice?.includes('MARKDOWN') === true)
  await terminal.waitForRender()
  assert.match(terminal.getViewport().join('\n'), /prepared markdown export/iu)

  terminal.sendInput('\u000f')
  await terminal.waitForRender()
  const selector = terminal.getViewport().join('\n')
  assert.match(selector, /Terminal workflow/u)
  assert.match(selector, /Terminal copy/u)
  terminal.sendInput('\u001b')

  view.stop()
  await done
})

test('cancel command follows the focused run and its conversation during concurrent work', async () => {
  const { execution } = heldFixtureExecution()
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const first = await app.conversations.lifecycle.create({
    operationId: 'op-tui-focus-cancel-create-first',
    title: 'Parallel run A',
  })
  const firstRun = app.send({
    operationId: 'op-tui-focus-cancel-first',
    text: 'parallel run A',
  })
  await firstRun.admissionReady
  await waitUntil(() => app.state().activeRuns.length === 1)

  await app.conversations.lifecycle.create({
    operationId: 'op-tui-focus-cancel-create-second',
    title: 'Parallel run B',
  })
  const secondRun = app.send({
    operationId: 'op-tui-focus-cancel-second',
    text: 'parallel run B',
  })
  await secondRun.admissionReady
  await waitUntil(() => app.state().activeRuns.length === 2)
  app.focusRun({ operationId: 'op-tui-focus-cancel-focus-first', runId: firstRun.runId })

  const controller = createApplicationUiController(app)
  const before = controller.view()
  assert.equal(before.conversationId, first.id)
  assert.equal(before.conversationTitle, first.title)
  assert.equal(before.activeRunId, firstRun.runId)
  assert.equal(before.focusedRunId, firstRun.runId)

  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => 'op-tui-focus-cancel-command',
  })
  const done = view.start()
  try {
    terminal.sendInput('/cancel')
    terminal.sendInput('\r')
    await waitUntil(
      () => app.state().runs.find((run) => run.id === firstRun.runId)?.status === 'aborted',
    )
    assert.equal(app.state().runs.find((run) => run.id === secondRun.runId)?.status, 'streaming')
  } finally {
    view.stop()
    await done
    if (app.state().runs.find((run) => run.id === secondRun.runId)?.status === 'streaming') {
      const cleanup = await app.cancelRun({
        operationId: 'op-tui-focus-cancel-cleanup',
        runId: secondRun.runId,
        terminalStatus: 'aborted',
      })
      await cleanup.completion
    }
    await app.close()
  }
})

test('cancel command preserves a focused detached run for remote cancellation', async () => {
  let releaseStream: (() => void) | undefined
  let cancellationCalls = 0
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      streaming: { ...DEFAULT_RUN_CAPABILITIES.streaming, replay: true, detach: true },
      controls: { ...DEFAULT_RUN_CAPABILITIES.controls, recreate: true },
    }),
    async *streamTurn(input): AsyncIterable<never> {
      await new Promise<void>((resolve) => {
        releaseStream = resolve
        if (input.signal.aborted) resolve()
        else input.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield* []
    },
    detachRun: async (input) => {
      releaseStream?.()
      return { operationId: input.operationId, outcome: 'accepted' as const }
    },
    cancelRun: async (input) => {
      cancellationCalls += 1
      return { operationId: input.operationId, outcome: 'accepted' as const }
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const active = app.send({ operationId: 'op-tui-detached-send', text: 'retain this run' })
  await active.admissionReady
  await waitUntil(() => app.state().activeRunId !== null)
  const detached = await app.detachRun({
    operationId: 'op-tui-detached-detach',
    runId: active.runId,
  })
  await detached.completion
  assert.equal(app.state().runs.find((run) => run.id === active.runId)?.status, 'detached')

  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => 'op-tui-detached-cancel',
  })
  const done = view.start()
  try {
    terminal.sendInput('/cancel')
    terminal.sendInput('\r')
    await waitUntil(
      () => app.state().runs.find((run) => run.id === active.runId)?.status === 'aborted',
    )
    assert.equal(cancellationCalls, 1)
  } finally {
    view.stop()
    await done
    await app.close()
  }
})

test('the terminal saves and restores independent unsent conversation drafts', async () => {
  const terminal = new VirtualTerminal(100, 30)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  const firstConversationId = app.state().conversationId
  const firstBranchId = app.state().branchId
  await app.conversations.lifecycle.rename({
    operationId: 'op-draft-ui-rename-first',
    conversationId: firstConversationId,
    title: 'Alpha draft source',
  })
  const secondConversation = await app.conversations.lifecycle.create({
    operationId: 'op-draft-ui-create-second',
    title: 'Beta draft target',
  })
  await app.conversations.lifecycle.open({
    operationId: 'op-draft-ui-open-first',
    conversationId: firstConversationId,
    branchId: firstBranchId,
  })
  const controller = createApplicationUiController(app)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-draft-ui-${++operation}`,
  })
  const done = view.start()

  terminal.sendInput('alpha unsent draft')
  await waitUntil(
    () =>
      app.state().drafts.find((draft) => draft.branchId === firstBranchId)?.text ===
      'alpha unsent draft',
  )
  terminal.sendInput('\u000f')
  await waitUntil(() => terminal.getViewport().join('\n').includes('type to filter'))
  terminal.sendInput('Beta draft target')
  terminal.sendInput('\r')
  await waitUntil(() => app.state().conversationId === secondConversation.id)
  assert.equal(view.editor.getText(), '')

  terminal.sendInput('beta unsent draft')
  await waitUntil(
    () =>
      app.state().drafts.find((draft) => draft.branchId === secondConversation.activeBranchId)
        ?.text === 'beta unsent draft',
  )
  terminal.sendInput('\u000f')
  await waitUntil(() => terminal.getViewport().join('\n').includes('type to filter'))
  terminal.sendInput('Alpha draft source')
  terminal.sendInput('\r')
  await waitUntil(() => app.state().conversationId === firstConversationId)
  await waitUntil(() => view.editor.getText() === 'alpha unsent draft')
  assert.equal(
    app.state().drafts.find((draft) => draft.branchId === firstBranchId)?.text,
    'alpha unsent draft',
  )
  assert.equal(
    app.state().drafts.find((draft) => draft.branchId === secondConversation.activeBranchId)?.text,
    'beta unsent draft',
  )

  view.stop()
  await done
})

test('Ctrl+C clears, cancels, then requires a second idle press to quit', async () => {
  const terminal = new VirtualTerminal(80, 24)
  const tui = new TuiMainScreen(terminal)
  const { execution } = heldFixtureExecution()
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const controller = createApplicationUiController(app)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-cancel-flow-${++operation}`,
  })
  let stopped = false
  const done = view.start().then(() => {
    stopped = true
  })

  terminal.sendInput('running turn')
  terminal.sendInput('\r')
  await waitUntil(() => app.state().activeRunId !== null)
  terminal.sendInput('unsent draft')
  terminal.sendInput('\u0003')
  assert.equal(view.editor.getText(), '')
  assert.notEqual(app.state().activeRunId, null)

  terminal.sendInput('\u0003')
  await app.waitForIdle()
  assert.equal(app.state().runs[0]?.status, 'aborted')
  assert.equal(stopped, false)

  terminal.sendInput('\u0003')
  await terminal.waitForRender()
  assert.equal(stopped, false)
  assert.match(terminal.getViewport().join('\n'), /Ctrl\+C again to quit/u)
  terminal.sendInput('\u0003')
  await done
  assert.equal(stopped, true)
})

type TestApplication = ReturnType<typeof createBraidApplication>

/** Advances one millisecond per reading so admission and activity times are distinct and ordered. */
class SteppingClock implements Clock {
  readonly #start = Date.now()
  #tick = 0

  now(): string {
    this.#tick += 1
    return new Date(this.#start + this.#tick).toISOString()
  }
}

/** Runs that stay active and report tool calls only when the test asks, stamped by `clock`. */
function reportingRunsExecution(clock: Clock): {
  readonly execution: ExecutionPort
  readonly report: (app: TestApplication, runId: string, count: number) => Promise<void>
} {
  const streams = new Map<
    string,
    { readonly push: (count: number) => void; readonly end: () => void; reported: number }
  >()
  const execution: ExecutionPort = {
    capabilities: () => DEFAULT_RUN_CAPABILITIES,
    async *streamTurn(input) {
      let pending = 0
      let sequence = 0
      let ended = input.signal.aborted
      let wake: (() => void) | undefined
      const notify = () => {
        const resolve = wake
        wake = undefined
        resolve?.()
      }
      streams.set(input.runId, {
        push: (count) => {
          pending += count
          notify()
        },
        end: () => {
          ended = true
          notify()
        },
        reported: 0,
      })
      input.signal.addEventListener(
        'abort',
        () => {
          ended = true
          notify()
        },
        { once: true },
      )
      while (!ended) {
        if (pending === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
          continue
        }
        pending -= 1
        sequence += 1
        const at = clock.now()
        yield {
          runId: input.runId,
          eventId: `${input.runId}-tool-${sequence}`,
          sequence,
          receivedAt: at,
          occurredAt: at,
          event: {
            type: 'tool_call',
            toolName: 'read',
            toolCallId: `${input.runId}-call-${sequence}`,
            args: {},
          },
        }
      }
    },
    cancelRun: async (input) => {
      streams.get(input.runId)?.end()
      return { operationId: input.operationId, outcome: 'accepted' as const }
    },
  }
  return {
    execution,
    report: async (app, runId, count) => {
      const stream = streams.get(runId)
      assert(stream, `run ${runId} is not streaming`)
      stream.reported += count
      const target = stream.reported
      stream.push(count)
      // A guard against a lost event, not a speed check: a burst of 260 takes about 3 s on an idle
      // gate host and passed 10 s on one whose CPU was saturated by other gates.
      await waitUntil(
        () =>
          (app.state().runs.find((run) => run.id === runId)?.lastProviderSequence ?? 0) >= target,
        60_000,
      )
    },
  }
}

async function admitInNewConversation(app: TestApplication, name: string): Promise<string> {
  await app.conversations.lifecycle.create({
    operationId: `op-activity-order-create-${name}`,
    title: `Activity order ${name}`,
  })
  const run = app.send({ operationId: `op-activity-order-send-${name}`, text: `run ${name}` })
  await run.admissionReady
  return run.runId
}

/** F2, Tab, one arrow, Enter, as a person switches runs; `whileOpen` reports activity meanwhile. */
async function focusFromRunsList(
  terminal: VirtualTerminal,
  app: TestApplication,
  arrow: string,
  expectedRunId: string,
  whileOpen: () => Promise<void>,
): Promise<void> {
  terminal.sendInput('\u001bOQ')
  await terminal.waitForRender()
  assert.match(terminal.getViewport().join('\n'), /activity · \d+/u)
  await whileOpen()
  await terminal.waitForRender()
  terminal.sendInput('\t')
  await terminal.waitForRender()
  const selected = terminal.getViewport().find((line) => line.includes('›'))
  assert.ok(
    selected?.includes(`run ${app.state().focusedRunId}`),
    `Tab must start the runs list on the focused run, not: ${selected}`,
  )
  terminal.sendInput(arrow)
  terminal.sendInput('\r')
  await waitUntil(() => app.state().focusedRunId === expectedRunId)
  await terminal.waitForRender()
  // Enter opened the run's details at 80 columns; the first Escape returns to the list.
  terminal.sendInput('\u001b')
  await terminal.waitForRender()
  terminal.sendInput('\u001b')
  await terminal.waitForRender()
  assert.doesNotMatch(terminal.getViewport().join('\n'), /runs · \d+/u)
}

async function startActivityOrderTerminal(app: TestApplication): Promise<{
  readonly terminal: VirtualTerminal
  readonly stop: () => Promise<void>
}> {
  const terminal = new VirtualTerminal(80, 24)
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-activity-order-terminal-${++operation}`,
  })
  const done = view.start()
  await terminal.waitForRender()
  return {
    terminal,
    stop: async () => {
      view.stop()
      await done
    },
  }
}

async function cancelStreamingRuns(app: TestApplication): Promise<void> {
  for (const run of app.state().runs) {
    if (run.status !== 'streaming') continue
    const cancelled = await app.cancelRun({
      operationId: `op-activity-order-cleanup-${run.id}`,
      runId: run.id,
      terminalStatus: 'aborted',
    })
    await cancelled.completion
  }
}

test('F2, Tab, Down focuses the same run while two concurrent runs flip the activity order', async () => {
  const burst = Math.ceil(MAX_VISIBLE_RUNS / 2) + 10
  const clock = new SteppingClock()
  const runs = reportingRunsExecution(clock)
  const app = createBraidApplication({ fixture: 'deterministic', execution: runs.execution, clock })
  app.initialize('/workspace')
  const runA = await admitInNewConversation(app, 'a')
  const runB = await admitInNewConversation(app, 'b')
  await waitUntil(() => app.state().activeRuns.length === 2)
  app.focusRun({ operationId: 'op-activity-order-focus-b', runId: runB })
  const { terminal, stop } = await startActivityOrderTerminal(app)
  try {
    // A reported last, so A's rows lead the activity feed.
    await runs.report(app, runA, burst)
    await focusFromRunsList(terminal, app, '\u001b[B', runA, () => runs.report(app, runA, 3))
    await focusFromRunsList(terminal, app, '\u001b[A', runB, () => runs.report(app, runA, 3))
    // B now reports last: the feed order flips and outgrows the projection's row window.
    await runs.report(app, runB, burst)
    await focusFromRunsList(terminal, app, '\u001b[B', runA, () => runs.report(app, runB, 3))
    terminal.sendInput('\u001bOQ')
    await terminal.waitForRender()
    terminal.sendInput('\t')
    await terminal.waitForRender()
    const runsList = terminal.getViewport().join('\n')
    assert.match(runsList, /runs · 2/u)
    assert.ok(
      runsList.indexOf(`run ${runB}`) < runsList.indexOf(`run ${runA}`),
      'the runs list orders runs by admission, newest first',
    )
    terminal.sendInput('\u001b')
    await terminal.waitForRender()
  } finally {
    await stop()
    await cancelStreamingRuns(app)
    await app.close()
  }
})

test('Tab starts the runs list on the focused run however much activity arrived after F2', async () => {
  const clock = new SteppingClock()
  const runs = reportingRunsExecution(clock)
  const app = createBraidApplication({ fixture: 'deterministic', execution: runs.execution, clock })
  app.initialize('/workspace')
  const first = await admitInNewConversation(app, 'first')
  const middle = await admitInNewConversation(app, 'middle')
  const newest = await admitInNewConversation(app, 'newest')
  await waitUntil(() => app.state().activeRuns.length === 3)
  app.focusRun({ operationId: 'op-activity-order-focus-middle', runId: middle })
  const { terminal, stop } = await startActivityOrderTerminal(app)
  try {
    // Rows reported while the feed is open push its selected row down; Tab must not inherit that.
    await focusFromRunsList(terminal, app, '\u001b[B', first, () => runs.report(app, newest, 5))
  } finally {
    await stop()
    await cancelStreamingRuns(app)
    await app.close()
  }
})

test('tool cards name their target and carry no per-card hints', async () => {
  const calls = [
    ['Bash', { command: 'npm test' }],
    ['Read', { file_path: '/workspace/src/slugify.js' }],
    ['Edit', { file_path: '/workspace/src/slugify.js', old_string: 'a', new_string: 'b' }],
    ['Bash', { command: 'npm test\nnpm run lint' }],
  ] as const
  const execution: ExecutionPort = {
    capabilities: () => DEFAULT_RUN_CAPABILITIES,
    async *streamTurn(input) {
      for (const [index, [toolName, args]] of calls.entries()) {
        const toolCallId = `call-${index + 1}`
        yield { type: 'tool_call', toolName, toolCallId, args }
        yield { type: 'tool_result', toolName, toolCallId, result: 'ok' }
      }
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: 'All 6 tests pass.',
        task: { id: `task-${input.runId}`, intent: input.text },
        timestamp: '2026-12-01T00:00:00.000Z',
      }
    },
  }
  const terminal = new VirtualTerminal(90, 24)
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ color: 'truecolor' }),
    workspace: '/workspace',
    nextOperationId: () => `op-tool-cards-${++operation}`,
  })
  const done = view.start()
  terminal.sendInput('Make the failing test pass.')
  terminal.sendInput('\r')
  await waitUntil(() => app.state().runs.length === 1)
  await app.waitForIdle()
  await terminal.waitForRender()

  const screen = terminal.getViewport().map((line) => line.trimEnd())
  const cards = screen.filter((line) => /^\s*[✓●✗]/u.test(line)).map((line) => line.trim())
  assert.deepEqual(cards, [
    '✓ Bash npm test',
    '✓ Read src/slugify.js',
    '✓ Edit src/slugify.js',
    '✓ Bash npm test',
  ])
  const text = screen.join('\n')
  assert.equal(text.match(/Ctrl\+E/gu)?.length, 1, text)
  assert.doesNotMatch(text, /\/workspace\//u)
  assert.doesNotMatch(text, /\d+\/\d+/u)

  view.stop()
  await done
})

test('Claude Code tool cards through a CLI Bridge name their target and outcome', async () => {
  // cli-bridge streams each harness tool as `tool_calls` with JSON arguments, then its
  // `tool_results` outcome; the retained provider must settle the card from both.
  const bridge = await startRuntimeBridgeServer({
    responseText: 'All 6 tests pass.',
    tools: [
      {
        id: 'toolu_1',
        name: 'Bash',
        input: { command: 'npm test' },
        outcome: { status: 'error', error: '1 failing' },
      },
      {
        id: 'toolu_2',
        name: 'Edit',
        input: { file_path: '/workspace/src/slugify.js', old_string: 'a', new_string: 'b' },
        outcome: { status: 'completed', output: 'edited' },
      },
      {
        id: 'toolu_3',
        name: 'Bash',
        input: { command: 'npm test' },
        outcome: { status: 'completed', output: '6 passing' },
      },
    ],
  })
  const at = '2026-12-01T00:00:00.000Z'
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-local-bridge'),
    kind: 'cli-bridge',
    name: 'local bridge',
    endpoint: bridge.endpoint,
    providerOptions: { transport: 'local' },
    createdAt: at,
    updatedAt: at,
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
  const terminal = new VirtualTerminal(90, 24)
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ color: 'truecolor' }),
    workspace: '/workspace',
    nextOperationId: () => `op-bridge-cards-${++operation}`,
  })
  try {
    app.initialize('/workspace')
    await app.configuration.selectConnection({
      connection,
      operation: {
        id: createOperationId('operation-select-local-bridge'),
        kind: 'connection-change',
        requestDigest: canonicalDigest({
          command: 'select_connection',
          connectionId: connection.id,
        }),
        status: 'acknowledged',
        target: { kind: 'connection', id: connection.id },
        result: { connectionId: connection.id },
        createdAt: at,
        updatedAt: at,
        acknowledgedAt: at,
      },
    })
    const done = view.start()
    try {
      terminal.sendInput('Make the failing test pass.')
      terminal.sendInput('\r')
      await waitUntil(() => app.state().runs[0]?.complete === true).catch(() => {
        const run = app.state().runs[0]
        assert.fail(
          JSON.stringify({
            status: run?.status,
            complete: run?.complete,
            run: String(JSON.stringify(run)).slice(0, 4000),
            state: String(JSON.stringify(app.state().messages)).slice(0, 2000),
            requests: bridge.requests.map((request) => request.body.model),
            screen: terminal.getViewport().map((line) => line.trimEnd()),
          }),
        )
      })
      await app.waitForIdle()
      await terminal.waitForRender()

      const screen = terminal.getViewport().map((line) => line.trimEnd())
      const text = screen.join('\n')
      assert.equal(app.state().runs[0]?.status, 'completed', text)
      assert.equal(bridge.requests[0]?.body.model, 'claude-code/sonnet', text)
      const cards = screen
        .filter((line) => /^\s*[✓●✗·] (?:Bash|Edit)\b/u.test(line))
        .map((line) => line.trim())
      assert.deepEqual(
        cards,
        ['✗ Bash npm test · failed', '✓ Edit src/slugify.js', '✓ Bash npm test'],
        text,
      )
      assert.match(text, /All 6 tests pass\./u)
    } finally {
      view.stop()
      await done
    }
  } finally {
    await app.close()
    await bridge.close()
  }
})

test('the / completion menu lists only runnable commands in plain words', async () => {
  const terminal = new VirtualTerminal(90, 24)
  const app = createBraidApplication({ fixture: 'deterministic' })
  app.initialize('/workspace')
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ color: 'truecolor' }),
    workspace: '/workspace',
    nextOperationId: () => 'op-completion',
  })
  const done = view.start()
  try {
    terminal.sendInput('/a')
    const menu = () => terminal.getViewport().map((line) => line.trimEnd())
    await waitUntil(() => menu().some((line) => /\banalyze\b/u.test(line)))
    await terminal.waitForRender()
    const text = menu().join('\n')
    assert.match(text, /\bask\s+Ask what a finished run proved/u, text)
    assert.match(text, /\banalyze\s+Review a finished run/u, text)
    assert.doesNotMatch(text, /frozen|recipe|trace-analysis|unavailable —/u, text)
    assert.doesNotMatch(text, /^\s*(?:→\s*)?\/?(?:approve|automate|attach)\b/mu, text)
  } finally {
    view.stop()
    await done
  }
})
