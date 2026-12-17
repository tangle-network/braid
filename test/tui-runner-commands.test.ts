/**
 * Slash commands the runner advertises: the real terminal app over a virtual terminal, with an
 * execution port that reports a command list for the session and records each turn it is given.
 * Braid must list exactly what the provider reported, send an advertised command as typed, and
 * keep refusing a name nobody advertised.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import type { ExecuteTurnInput, ExecutionPort } from '../src/ports/execution.js'
import { DEFAULT_RUN_CAPABILITIES } from '../src/ports/execution.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

async function waitUntil(
  predicate: () => boolean,
  what: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const ADVERTISED = [
  {
    name: 'review-pr',
    description: 'Review a pull request',
    argumentHint: '<number>',
    source: 'user',
  },
  { name: 'compact' },
  // Braid cannot send these back as `/name`, so it must not list them.
  { name: 'has space' },
  { name: '/slashed' },
  { description: 'no name' },
]

test('the runner commands a provider reports are listed, offered and sent as typed', async () => {
  const turns: ExecuteTurnInput[] = []
  const asked: string[] = []
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      sessions: { continue: true, messages: false },
    }),
    admit: (input) => ({ providerSessionId: input.sessionId ?? 'session-runner-commands' }),
    async *streamTurn(input) {
      turns.push(input)
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: input.text.startsWith('/review-pr') ? 'REVIEW_COMMAND_RAN' : 'First answer.',
        metadata: { tokenUsage: { input: 1, output: 1 } },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:00.000Z',
      }
    },
    // The provider's answer for the session, with entries no client could send back.
    runnerCommands: async ({ runId }) => {
      asked.push(runId)
      return ADVERTISED as never
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const controller = createApplicationUiController(app)
  const recording = new FlowRecording(
    'runner-commands',
    process.env.BRAID_RUNNER_COMMANDS_CAPTURE_ROOT,
    100,
    30,
  )
  const { terminal } = recording
  const { TuiMainScreen } = await import('@earendil-works/pi-tui')
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => {
      operation += 1
      return `operation-runner-commands-${operation}`
    },
  })
  const done = view.start()
  const screen = (): string => terminal.getViewport().join('\n')
  const completed = (): number =>
    app.state().runs.filter((run) => run.status === 'completed').length
  try {
    // Before the runner has started there is no list, and Braid offers none.
    assert.deepEqual(controller.view().runnerCommands, [])
    terminal.sendInput('hello')
    terminal.sendInput('\r')
    await waitUntil(() => completed() === 1, 'the first run')
    await waitUntil(() => (controller.view().runnerCommands?.length ?? 0) > 0, 'the command list')
    assert.equal(asked.length, 1)
    assert.deepEqual(controller.view().runnerCommands, [
      {
        name: 'review-pr',
        description: 'Review a pull request',
        argumentHint: '<number>',
        source: 'user',
      },
      { name: 'compact' },
    ])

    // Typing the start of a runner command offers it under the runner's own name.
    terminal.sendInput('/rev')
    await waitUntil(
      () => /review-pr/u.test(screen()) && /from the runner/u.test(screen()),
      'the command in the completion list',
    )
    assert.match(screen(), /<number> · Review a pull request/u)
    await recording.frame('completion-offers-the-runner-command')
    terminal.sendInput('iew-pr 12')
    await waitUntil(() => view.editor.getText() === '/review-pr 12', 'the typed command')
    terminal.sendInput('\r')

    // The runner received the command line unchanged, as its own turn.
    await waitUntil(() => turns.length === 2, 'the command turn')
    assert.equal(turns[1]?.text, '/review-pr 12')
    await waitUntil(() => completed() === 2, 'the command run')
    await waitUntil(() => /REVIEW_COMMAND_RAN/u.test(screen()), 'the command output')
    // A session whose list is recorded is not asked again: listing can cost a runner start.
    assert.equal(asked.length, 1)
    await recording.frame('command-ran-as-typed')

    // A name nobody advertised is still refused and reaches no runner.
    terminal.sendInput('/slashed now')
    await waitUntil(() => view.editor.getText() === '/slashed now', 'the unadvertised command')
    terminal.sendInput('\r')
    await waitUntil(() => /unknown command \/slashed/u.test(screen()), 'the refusal')
    assert.equal(turns.length, 2)
    await recording.frame('unadvertised-name-refused')
    await recording.finish('Runner commands: offered, sent as typed, an unadvertised name refused')
  } finally {
    view.stop()
    await done
    await app.close()
  }
})

test('reading the command list never holds the next queued turn', async () => {
  const turns: string[] = []
  let endFirst = (): void => undefined
  const firstMayEnd = new Promise<void>((resolve) => {
    endFirst = resolve
  })
  let answerList = (): void => undefined
  const listMayAnswer = new Promise<void>((resolve) => {
    answerList = resolve
  })
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      sessions: { continue: true, messages: false },
    }),
    admit: (input) => ({ providerSessionId: input.sessionId ?? 'session-slow-list' }),
    async *streamTurn(input) {
      turns.push(input.text)
      if (turns.length === 1) await firstMayEnd
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: `Answered ${input.text}.`,
        metadata: { tokenUsage: { input: 1, output: 1 } },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:00.000Z',
      }
    },
    // A provider that takes its time: it answers only once the test lets it.
    runnerCommands: async () => {
      await listMayAnswer
      return ADVERTISED as never
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  try {
    const first = app.send({ operationId: 'operation-slow-list-first', text: 'first' })
    await first.admissionReady
    await waitUntil(() => turns.length === 1, 'the first turn')
    app.queueInput({ operationId: 'operation-slow-list-second', text: 'second' })
    endFirst()
    // The list for the first run is still unanswered when the queued turn runs.
    await waitUntil(() => turns.length === 2, 'the queued turn while the list is being read')
    assert.deepEqual(turns, ['first', 'second'])
    answerList()
    await waitUntil(
      () => app.state().runs.filter((run) => run.status === 'completed').length === 2,
      'both runs',
    )
  } finally {
    endFirst()
    answerList()
    await app.close()
  }
})
