/**
 * Steering a running turn from the terminal: the real terminal app over a virtual terminal, with
 * an execution port that reports steering for the run, as a provider whose route proves it does,
 * and that writes the guidance it was handed into the same turn's output.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { DEFAULT_RUN_CAPABILITIES } from '../src/ports/execution.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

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

test('Alt+S steers the running turn: the provider gets the text once and the same run uses it', async () => {
  const steers: { readonly runId: string; readonly text: string }[] = []
  let steered!: (text: string) => void
  const guidance = new Promise<string>((resolve) => {
    steered = resolve
  })
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      controls: { ...DEFAULT_RUN_CAPABILITIES.controls, queue: true, steer: true },
    }),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      yield { type: 'text_delta', text: 'Reading the parser. ' }
      const text = await guidance
      yield {
        type: 'final',
        status: 'completed',
        reason: 'completed',
        text: `Reading the parser. Steered: ${text}`,
        metadata: { tokenUsage: { input: 1, output: 1 } },
        task: { id: input.runId, intent: input.text },
        timestamp: '2026-12-14T00:00:01.000Z',
      }
    },
    steerRun: async (input) => {
      steers.push({ runId: input.runId, text: input.text })
      steered(input.text)
      return { operationId: input.operationId, outcome: 'accepted' as const }
    },
  }
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const recording = new FlowRecording('steer', process.env.BRAID_STEER_CAPTURE_ROOT, 100, 30)
  const { terminal } = recording
  const { TuiMainScreen } = await import('@earendil-works/pi-tui')
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-steer-flow-${++operation}`,
  })
  const done = view.start()
  const screen = (): string => terminal.getViewport().join('\n')
  try {
    terminal.sendInput('Fix the parser bug')
    terminal.sendInput('\r')
    // Streamed text is held back until enough follows it, so the run's state says it is running.
    await waitUntil(
      () => app.state().activeRunId !== null && /› queue/u.test(screen()),
      'the running turn',
      screen,
    )

    // The composer queues by default while a run is active; Alt+S switches it to steer.
    terminal.sendInput('\u001bs')
    await waitUntil(() => /› steer/u.test(screen()), 'the steer composer', screen)
    terminal.sendInput('look at the tokenizer first')
    await waitUntil(
      () => view.editor.getText() === 'look at the tokenizer first',
      'the steer text in the composer',
    )
    await recording.frame('composer-in-steer-mode')
    terminal.sendInput('\r')

    await waitUntil(() => steers.length === 1, 'the steer at the provider')
    const run = app.state().runs[0]
    assert.ok(run)
    assert.deepEqual(steers, [{ runId: run.id, text: 'look at the tokenizer first' }])
    await waitUntil(
      () => app.state().runs.some((candidate) => candidate.status === 'completed'),
      'the steered run to complete',
    )
    await waitUntil(
      () => /Steered: look at the tokenizer first/u.test(screen()),
      'the steered output',
      screen,
    )
    // One run took the guidance: nothing was queued and no second turn began.
    assert.equal(app.state().runs.length, 1)
    assert.equal(app.state().queuedInputs.length, 0)
    await recording.frame('same-run-used-the-guidance')
    await recording.finish('Steer: Alt+S sends guidance to the running turn')
  } finally {
    // A failed run of this test must not leave the turn waiting for guidance.
    steered('the test ended')
    view.stop()
    await done
    await app.close()
  }
})
