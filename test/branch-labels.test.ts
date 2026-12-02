import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { TuiMainScreen, visibleWidth } from '@earendil-works/pi-tui'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { VirtualTerminal } from './support/virtual-terminal.js'

// The README frame guard is a release helper without a product declaration; load it
// from the repository (tests run with the repository as the working directory).
const { presentableFrameProblems } = (await import(
  pathToFileURL(`${process.cwd()}/scripts/live-demo/public-safety.mjs`).href
)) as {
  presentableFrameProblems(value: string, options?: { allowConnectionName?: boolean }): string[]
}

const TASK = 'Make the failing test pass without changing the tests.'

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 5_000
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('the fork preview, /graph and a learned lesson name branches and tasks, never ids, at 90x24', async () => {
  const columns = 90
  const terminal = new VirtualTerminal(columns, 24)
  const tui = new TuiMainScreen(terminal)
  const app = createBraidApplication({ fixture: 'deterministic', chunkDelayMs: 0 })
  app.initialize('/workspace')
  const controller = createApplicationUiController(app)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-branch-labels-${++operation}`,
  })
  const done = view.start()
  const screen = async (): Promise<string> => {
    await terminal.waitForRender()
    const lines = terminal.getViewport()
    for (const line of lines) assert.ok(visibleWidth(line) <= columns, line)
    return lines.join('\n')
  }
  const waitForScreen = async (text: string): Promise<string> => {
    const deadline = performance.now() + 5_000
    while (true) {
      const current = await screen()
      if (current.includes(text)) return current
      if (performance.now() >= deadline)
        throw new Error(`Timed out waiting for ${text}:\n${current}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const assertPresentable = (frame: string): void =>
    assert.deepEqual(presentableFrameProblems(frame), [], frame)
  try {
    const sent = app.send({ operationId: 'op-branch-labels-task', text: TASK })
    await sent.completion
    await app.waitForIdle()

    terminal.sendInput('/fork')
    terminal.sendInput('\r')
    const preview = await waitForScreen('to branch 2')
    assert.match(preview, /from main · \d+ messages?/u)
    assert.doesNotMatch(preview, /source branch|destination branch|boundary:/u)
    assertPresentable(preview)
    terminal.sendInput('\r')
    await waitUntil(() => app.state().branches.length === 2, 'the fork to create branch 2')
    await app.waitForIdle()
    assert.equal(controller.view().branchLabel, 'branch 2')

    terminal.sendInput('/graph')
    terminal.sendInput('\r')
    const graph = await waitForScreen('conversation graph')
    assert.match(graph, /\bmain\b/u)
    assert.match(graph, /branch 2/u)
    assert.match(graph, /Make the failing test pass/u)
    assert.doesNotMatch(graph, /get_graph|\bid: |\btype: /u)
    assertPresentable(graph)
    terminal.sendInput('\u001b')
    await waitUntil(
      () => !terminal.getViewport().join('\n').includes('conversation graph'),
      'graph close',
    )

    await app.feedback.record({
      operationId: 'op-branch-labels-feedback',
      runId: sent.runId,
      outcome: 'accept',
      reason: 'Fixed the code and proved it with a passing test.',
    })
    terminal.sendInput('/profile learn careful-agent.json')
    terminal.sendInput('\r')
    assertPresentable(await waitForScreen('learned profile'))
    terminal.sendInput('\r')
    const lesson = await waitForScreen('From your feedback on "Make the failing')
    assert.doesNotMatch(lesson, new RegExp(String(sent.runId), 'u'))
    assertPresentable(lesson)
  } finally {
    view.stop()
    await done
  }
})
