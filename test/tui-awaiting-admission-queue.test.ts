import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication, createDeterministicExecution } from '../src/app/composition.js'
import type { ExecuteTurnInput, ExecutionPort } from '../src/ports/execution.js'
import { DEFAULT_RUN_CAPABILITIES } from '../src/ports/execution.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { VirtualTerminal } from './support/virtual-terminal.js'

async function waitUntil(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function heldAdmitExecution(): {
  readonly execution: ExecutionPort
  readonly releaseAdmit: () => void
} {
  let releaseAdmit!: () => void
  const admitGate = new Promise<void>((resolve) => {
    releaseAdmit = resolve
  })
  const inner = createDeterministicExecution()
  const execution: ExecutionPort = {
    admissionMode: 'async',
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      controls: { ...DEFAULT_RUN_CAPABILITIES.controls, queue: true, steer: false },
    }),
    admit: async (input: ExecuteTurnInput) => {
      await admitGate
      const admitted = inner.admit?.(input)
      return await Promise.resolve(admitted as NonNullable<typeof admitted>)
    },
    streamTurn: (input) => inner.streamTurn(input),
    cancelRun: (input) => inner.cancelRun!(input),
  }
  return { execution, releaseAdmit }
}

test('composer queues follow-up input while a send is awaiting admission (no blocking modal)', async () => {
  const { execution, releaseAdmit } = heldAdmitExecution()
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  const terminal = new VirtualTerminal(80, 24)
  const { TuiMainScreen } = await import('@earendil-works/pi-tui')
  const tui = new TuiMainScreen(terminal)
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: (() => {
      let n = 0
      return () => {
        n += 1
        return `operation-awaiting-admission-${n}`
      }
    })(),
  })
  const done = view.start()
  try {
    terminal.sendInput('first turn while admission holds')
    terminal.sendInput('\r')
    // Composer should clear for the in-flight send without a RUN_ACTIVE modal.
    await waitUntil(() => view.editor.getText() === '')
    await terminal.waitForRender()
    assert.doesNotMatch(terminal.getViewport().join('\n'), /RUN_ACTIVE/u)
    assert.doesNotMatch(terminal.getViewport().join('\n'), /awaiting admission/iu)

    terminal.sendInput('fleet follow-up while still awaiting')
    terminal.sendInput('\r')
    await waitUntil(() => view.editor.getText() === '')
    await terminal.waitForRender()
    // Old behavior opened UnavailablePanel with RUN_ACTIVE over the composer.
    assert.doesNotMatch(terminal.getViewport().join('\n'), /RUN_ACTIVE/u)
    assert.doesNotMatch(terminal.getViewport().join('\n'), /←\/esc close/u)

    releaseAdmit()
    await waitUntil(() =>
      app.state().queuedInputs.some((item) => item.text.includes('fleet follow-up')),
    )
    assert.ok(
      app.state().queuedInputs.some((item) => item.text === 'fleet follow-up while still awaiting'),
    )
  } finally {
    releaseAdmit()
    view.stop()
    await done
    await app.close()
  }
})
