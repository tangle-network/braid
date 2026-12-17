/**
 * Picking a session the runner already holds: the real terminal app over a virtual terminal,
 * with an execution port that lists two runner sessions and records each turn it is given.
 * `/new --session` must offer exactly the listed sessions, a typed start of an id must narrow
 * them, and the picked id must reach the provider with the conversation's first turn.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import type {
  ExecuteTurnInput,
  ExecutionPort,
  NativeSessionsInput,
} from '../src/ports/execution.js'
import { DEFAULT_RUN_CAPABILITIES } from '../src/ports/execution.js'
import { shownId } from '../src/views/tui/native-session-completion.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

const NEWEST = '5f0c1d2e-7a41-4c1b-9a55-0123456789ab'
const OLDER = '7b9e4f10-2c33-4d8a-8e21-fedcba987654'

async function waitUntil(
  predicate: () => boolean,
  what: string,
  screen?: () => string,
): Promise<void> {
  const deadline = performance.now() + 30_000
  while (!predicate()) {
    if (performance.now() >= deadline)
      throw new Error(`Timed out waiting for ${what}${screen === undefined ? '' : `\n${screen()}`}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('/new --session lists the runner sessions and opens the picked one', async () => {
  const asked: NativeSessionsInput[] = []
  const turns: ExecuteTurnInput[] = []
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      sessions: { continue: true, messages: false },
    }),
    admit: (input) => ({ providerSessionId: input.sessionId ?? `session-${input.runId}` }),
    nativeSessions: async (input) => {
      asked.push(input)
      return [
        { id: NEWEST, updatedAt: '2026-12-13T18:04:00.000Z', title: 'Fix the tokenizer' },
        { id: OLDER, updatedAt: '2026-12-12T09:30:00.000Z', title: 'Draft the release notes' },
      ]
    },
    async *streamTurn(input) {
      turns.push(input)
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: 'The release notes still need the upgrade steps.',
        metadata: { tokenUsage: { input: 1, output: 1 } },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:00.000Z',
      }
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const recording = new FlowRecording(
    'native-session-picker',
    process.env.BRAID_NATIVE_SESSION_PICKER_CAPTURE_ROOT,
    100,
    30,
  )
  const { terminal } = recording
  const { TuiMainScreen } = await import('@earendil-works/pi-tui')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-native-session-picker-${++operation}`,
  })
  const done = view.start()
  const screen = (): string => terminal.getViewport().join('\n')
  // One key at a time, as a person types: the list follows the keys.
  const type = (text: string): void => {
    for (const key of text) terminal.sendInput(key)
  }
  try {
    type('/new --session')
    await waitUntil(
      () => screen().includes(shownId(NEWEST)) && screen().includes(shownId(OLDER)),
      'both runner sessions to be listed',
      screen,
    )
    assert.match(screen(), /Fix the tokenizer · 2026-12-13 18:04 UTC/u)
    assert.match(screen(), /Draft the release notes · 2026-12-12 09:30 UTC/u)
    // Newest first, in the order the provider gave.
    assert.ok(screen().indexOf(shownId(NEWEST)) < screen().indexOf(shownId(OLDER)))
    // The list's column is narrower than an id, so the cut is marked and never silent.
    assert.equal(shownId(NEWEST), '5f0c1d2e-7a41-4c1b-9a55-01234…')
    await recording.frame('runner-sessions-listed')

    // The start of an id narrows the list to the sessions that begin with it.
    type(' 7b')
    await waitUntil(
      () => screen().includes(shownId(OLDER)) && !screen().includes(shownId(NEWEST)),
      'the list to narrow to the session that starts with 7b',
      screen,
    )
    await recording.frame('list-narrowed-by-the-typed-id')

    // Enter on the open list puts the picked id on the line and opens nothing yet.
    const conversations = app.state().conversations.length
    terminal.sendInput('\r')
    await waitUntil(
      () =>
        screen().includes(`/new --session ${OLDER}`) &&
        !screen().includes('Draft the release notes'),
      'the picked id on the composer line and the list closed',
      screen,
    )
    assert.equal(app.state().conversations.length, conversations)
    // One answer served every key of this choice.
    assert.equal(asked.length, 1)
    await recording.frame('picked-session-on-the-line')

    terminal.sendInput('\r')
    await waitUntil(
      // The notice is cut at the terminal's width; the start of the id names the session.
      () => /continues runner session 7b9e4f10-2c33/u.test(screen()),
      'the notice that names the picked runner session',
      screen,
    )
    const branch = app.state().branches.find((candidate) => candidate.id === app.state().branchId)
    assert.equal(branch?.nativeSessionId, OLDER)
    await recording.frame('conversation-opened-on-the-picked-session')

    type('What is left to write?')
    terminal.sendInput('\r')
    await waitUntil(
      () => app.state().runs.some((run) => run.status === 'completed'),
      'the first turn',
      screen,
    )
    await waitUntil(() => /still need the upgrade steps/u.test(screen()), 'the answer', screen)
    assert.equal(turns[0]?.nativeSessionId, OLDER)
    await recording.frame('first-turn-continued-the-picked-session')
    await recording.finish(
      'Native sessions: /new --session lists and opens a session the runner holds',
    )
  } finally {
    view.stop()
    await done
    await app.close()
  }
})

test('an id typed in full is sent with one Enter, with or without a list', async () => {
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      sessions: { continue: true, messages: false },
    }),
    admit: (input) => ({ providerSessionId: input.sessionId ?? `session-${input.runId}` }),
    nativeSessions: async () => [{ id: NEWEST }, { id: OLDER }],
    async *streamTurn(input) {
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: 'Done.',
        metadata: { tokenUsage: { input: 1, output: 1 } },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:00.000Z',
      }
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const recording = new FlowRecording('native-session-typed', undefined, 100, 30)
  const { terminal } = recording
  const { TuiMainScreen } = await import('@earendil-works/pi-tui')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-native-session-typed-${++operation}`,
  })
  const done = view.start()
  const screen = (): string => terminal.getViewport().join('\n')
  try {
    for (const key of `/new --session ${NEWEST}`) terminal.sendInput(key)
    // The whole id is on the line, so nothing is left to choose and the list is gone.
    await waitUntil(
      () =>
        screen().includes(`/new --session ${NEWEST}`) &&
        !screen().includes(shownId(OLDER)) &&
        !screen().includes(shownId(NEWEST)),
      'the list to close once the id is complete',
      screen,
    )
    terminal.sendInput('\r')
    await waitUntil(
      () => /continues runner session 5f0c1d2e-7a41/u.test(screen()),
      'the conversation to open on one Enter',
      screen,
    )
    const branch = app.state().branches.find((candidate) => candidate.id === app.state().branchId)
    assert.equal(branch?.nativeSessionId, NEWEST)
  } finally {
    view.stop()
    await done
    await app.close()
  }
})
