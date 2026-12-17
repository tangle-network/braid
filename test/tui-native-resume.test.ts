/**
 * Opening a conversation on a session the runner already holds: the real terminal app over a
 * virtual terminal, with an execution port that records each turn it is given. The runner's own
 * session id must reach the provider with every turn of the provider session it opened, and a
 * conversation opened the ordinary way must carry none.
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

const NATIVE_SESSION = '5f0c1d2e-7a41-4c1b-9a55-0123456789ab'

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

test('/new --session opens a conversation whose turns continue the runner session', async () => {
  const admitted: ExecuteTurnInput[] = []
  const turns: ExecuteTurnInput[] = []
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      sessions: { continue: true, messages: false },
    }),
    admit: (input) => {
      admitted.push(input)
      return { providerSessionId: input.sessionId ?? `session-${input.runId}` }
    },
    async *streamTurn(input) {
      turns.push(input)
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text:
          input.nativeSessionId === undefined
            ? 'I have no earlier session to draw on.'
            : 'We decided to fix the tokenizer first.',
        metadata: { tokenUsage: { input: 1, output: 1 } },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:00.000Z',
      }
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const recording = new FlowRecording(
    'native-resume',
    process.env.BRAID_NATIVE_RESUME_CAPTURE_ROOT,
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
    nextOperationId: () => `operation-native-resume-${++operation}`,
  })
  const done = view.start()
  const screen = (): string => terminal.getViewport().join('\n')
  const completed = (): number =>
    app.state().runs.filter((run) => run.status === 'completed').length
  try {
    terminal.sendInput(`/new --session ${NATIVE_SESSION} Parser work`)
    terminal.sendInput('\r')
    await waitUntil(
      () => /continues runner session 5f0c1d2e/u.test(screen()),
      'the notice that names the runner session',
      screen,
    )
    const branch = app.state().branches.find((candidate) => candidate.id === app.state().branchId)
    assert.equal(branch?.nativeSessionId, NATIVE_SESSION)
    await recording.frame('conversation-opened-on-the-runner-session')

    terminal.sendInput('What did we decide?')
    terminal.sendInput('\r')
    await waitUntil(() => completed() === 1, 'the first turn', screen)
    await waitUntil(() => /fix the tokenizer first/u.test(screen()), 'the answer', screen)
    assert.equal(admitted[0]?.nativeSessionId, NATIVE_SESSION)
    assert.equal(turns[0]?.nativeSessionId, NATIVE_SESSION)
    await recording.frame('first-turn-continued-the-runner-session')

    // The next turn continues the same provider session, whose identity includes the value.
    terminal.sendInput('And after that?')
    terminal.sendInput('\r')
    await waitUntil(() => completed() === 2, 'the second turn', screen)
    assert.equal(turns[1]?.sessionId, `session-${turns[0]?.runId}`)
    assert.equal(turns[1]?.nativeSessionId, NATIVE_SESSION)

    // An ordinary new conversation names no runner session.
    terminal.sendInput('/new Fresh start')
    terminal.sendInput('\r')
    await waitUntil(() => /Opened Fresh start/u.test(screen()), 'the plain notice', screen)
    terminal.sendInput('Hello')
    terminal.sendInput('\r')
    await waitUntil(() => completed() === 3, 'the turn in the new conversation', screen)
    assert.equal(turns[2]?.nativeSessionId, undefined)
    assert.equal(turns[2]?.sessionId, undefined)

    // Text that is not one runner session id opens nothing and says why.
    const conversations = app.state().conversations.length
    terminal.sendInput('/new --session not/a/session')
    terminal.sendInput('\r')
    await waitUntil(() => /runner session id is one word/u.test(screen()), 'the refusal', screen)
    assert.equal(app.state().conversations.length, conversations)
    await recording.frame('text-that-is-no-session-id-refused')
    await recording.finish('Native resume: /new --session continues a session the runner holds')
  } finally {
    view.stop()
    await done
    await app.close()
  }
})
