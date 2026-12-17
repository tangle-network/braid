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
  const deadline = performance.now() + 30_000
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('the fork preview and /graph name branches and turns, never ids, at 90x24', async () => {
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
    nextOperationId: () => `op-tui-labels-${++operation}`,
  })
  const done = view.start()
  const screen = async (): Promise<string> => {
    await terminal.waitForRender()
    const lines = terminal.getViewport()
    for (const line of lines) assert.ok(visibleWidth(line) <= columns, line)
    return lines.join('\n')
  }
  const waitForScreen = async (text: string): Promise<string> => {
    const deadline = performance.now() + 30_000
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
    const sent = app.send({ operationId: 'op-tui-labels-run', text: TASK })
    await sent.completion
    await app.waitForIdle()

    terminal.sendInput('/fork')
    terminal.sendInput('\r')
    const preview = await waitForScreen('New branch: branch 2')
    assert.match(preview, /New branch: branch 2 · from main/u)
    assert.match(preview, /Keeps the 2 messages so far/u)
    assert.match(preview, /Shares the project files/u)
    assert.doesNotMatch(
      preview,
      /source branch|destination branch|boundary:|provider session|connection-|conversation-|branch-|operation-/u,
    )
    assertPresentable(preview)
    terminal.sendInput('\r')
    await waitUntil(() => app.state().branches.length === 2, 'the fork to create branch 2')
    await app.waitForIdle()
    assert.equal(controller.view().branchLabel, 'branch 2')
    // The status line says the next message goes to the new branch.
    const forked = await waitForScreen('· branch 2')
    const statusLine = forked.split('\n').findLast((line) => / · branch 2\b/u.test(line)) ?? ''
    assert.match(statusLine, /^\S.* · branch 2\b/u, forked)
    console.log(`status line at 90x24: ${statusLine.trimEnd()}`)
    console.log(`fork preview at 90x24:\n${preview}`)

    terminal.sendInput('/graph')
    terminal.sendInput('\r')
    const graph = await waitForScreen('conversation graph')
    assert.match(graph, /\bmain\b/u)
    assert.match(graph, /branch 2/u)
    assert.match(graph, /Make the failing test pass/u)
    assert.doesNotMatch(graph, /get_graph|\bid: |\btype: /u)
    assertPresentable(graph)
  } finally {
    view.stop()
    await done
  }
})

test('a phone-width status line still names the forked branch', async () => {
  const columns = 40
  const terminal = new VirtualTerminal(columns, 16)
  const app = createBraidApplication({ fixture: 'deterministic', chunkDelayMs: 0 })
  app.initialize('/workspace')
  const controller = createApplicationUiController(app)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `op-tui-narrow-${++operation}`,
  })
  const done = view.start()
  try {
    await app.send({ operationId: 'op-tui-narrow-run', text: TASK }).completion
    await app.waitForIdle()
    terminal.sendInput('/fork')
    terminal.sendInput('\r')
    await waitUntil(() => controller.view().forkPreview !== undefined, 'the fork preview')
    await terminal.waitForRender()
    terminal.sendInput('\r')
    await waitUntil(() => app.state().branches.length === 2, 'the fork to create branch 2')
    await app.waitForIdle()
    // The fork's notice clears from a narrow status line; then the branch shows.
    let statusLine = ''
    const deadline = performance.now() + 30_000
    while (performance.now() < deadline) {
      await terminal.waitForRender()
      const lines = terminal.getViewport()
      for (const line of lines) assert.ok(visibleWidth(line) <= columns, line)
      statusLine = lines.findLast((line) => / · branch 2\b/u.test(line)) ?? ''
      if (statusLine !== '') break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.match(statusLine, /^\S.* · branch 2\b/u, terminal.getViewport().join('\n'))
    console.log(`status line at 40 columns: ${statusLine.trimEnd()}`)
  } finally {
    view.stop()
    await done
  }
})
