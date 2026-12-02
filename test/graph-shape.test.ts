import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { TuiMainScreen, visibleWidth } from '@earendil-works/pi-tui'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import type { ExecuteTurnInput } from '../src/ports/execution.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { contextTransferBridge } from './support/context-transfer-bridge.js'
import { VirtualTerminal } from './support/virtual-terminal.js'

const { presentableFrameProblems } = (await import(
  pathToFileURL(`${process.cwd()}/scripts/live-demo/public-safety.mjs`).href
)) as { presentableFrameProblems(value: string): string[] }

const AT = '2026-12-02T00:00:00.000Z'
const WORKSPACE = '/tmp/braid-hero-8SnyiY/take/slugify'
const TASK = 'Make the failing test pass without changing the tests.'
const BRIDGE: ConnectionRecord = {
  id: createConnectionId('connection-graph-bridge'),
  kind: 'cli-bridge',
  name: 'CLI Bridge',
  providerOptions: { transport: 'local' },
  createdAt: AT,
  updatedAt: AT,
  lastHealth: { status: 'unknown' },
}

/** Claude Code reads a directory as a file, as it did in a real take, then answers. */
async function* readsADirectory(input: ExecuteTurnInput): AsyncGenerator<BraidRuntimeEvent> {
  const home = process.env.HOME
  yield {
    type: 'message.part.updated',
    part: {
      id: `${input.runId}-read`,
      sessionID: 'session-claude',
      messageID: `${input.runId}-message`,
      type: 'tool',
      tool: 'Read',
      callID: `${input.runId}-read-call`,
      state: {
        status: 'error',
        input: { file_path: `${WORKSPACE}/src` },
        error: `EISDIR: illegal operation on a directory, read '${WORKSPACE}/src'${
          home === undefined || home.length < 2 ? '' : ` (config ${home}/.npmrc)`
        }`,
        time: { start: 1, end: 2 },
      },
    },
  } as unknown as BraidRuntimeEvent
  yield {
    type: 'final',
    task: { id: input.runId, intent: input.text },
    status: 'completed',
    reason: 'completed',
    text: 'The test passes now.',
    timestamp: AT,
  } as BraidRuntimeEvent
}

test('a Claude Code turn, a failed Read and a fork read as the conversation at 90x24', async () => {
  const columns = 90
  const terminal = new VirtualTerminal(columns, 24)
  const tui = new TuiMainScreen(terminal)
  const bridge = contextTransferBridge((input) =>
    input.profile.harness === 'claude-code' ? readsADirectory(input) : undefined,
  )
  const app = createBraidApplication({ fixture: 'deterministic', execution: bridge.execution })
  app.initialize(WORKSPACE)
  await app.configuration.selectConnection({
    connection: BRIDGE,
    operation: {
      id: createOperationId('operation-select-graph-bridge'),
      kind: 'connection-change',
      requestDigest: canonicalDigest({ command: 'select_connection', connectionId: BRIDGE.id }),
      status: 'acknowledged',
      target: { kind: 'connection', id: BRIDGE.id },
      result: { connectionId: BRIDGE.id },
      createdAt: AT,
      updatedAt: AT,
      acknowledgedAt: AT,
    },
  })
  await app.conversations.branches.setRunOverrides({
    operationId: 'operation-graph-claude',
    runner: 'claude-code',
    model: 'sonnet',
  })
  const controller = createApplicationUiController(app)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme(false),
    workspace: WORKSPACE,
    nextOperationId: () => `op-graph-shape-${++operation}`,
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
  try {
    const sent = await controller.dispatch({ type: 'send', operationId: 'op-graph-task', text: TASK })
    assert.equal(sent.kind, 'accepted', JSON.stringify(sent))
    if (sent.kind === 'accepted') await sent.completion
    await app.waitForIdle()

    // The failed card names the directory as the workspace does, never by its absolute path.
    const card = await waitForScreen('EISDIR')
    console.log(`failed card at 90x24:\n${card}`)
    assert.match(card, /Read src · failed/u)
    assert.match(card, /read 'src'/u)
    assert.ok(!card.includes(WORKSPACE), card)
    assert.ok(!card.includes('/tmp/'), card)
    const home = process.env.HOME
    if (home !== undefined && home.length > 1) {
      assert.match(card, /~\/\.npmrc/u)
      assert.ok(!card.includes(`${home}/`), card)
    }

    terminal.sendInput('/fork')
    terminal.sendInput('\r')
    await waitForScreen('to branch 2')
    terminal.sendInput('\r')
    const deadline = performance.now() + 5_000
    while (app.state().branches.length < 2) {
      assert.ok(performance.now() < deadline, 'the fork did not create branch 2')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await app.waitForIdle()

    terminal.sendInput('/graph')
    terminal.sendInput('\r')
    const graph = await waitForScreen('conversation graph')
    console.log(`/graph default at 90x24:\n${graph}`)
    assert.match(graph, /\bmain\b/u)
    assert.match(graph, /branch 2/u)
    assert.match(graph, /Make the failing test pass/u)
    assert.match(graph, /Claude Code/u)
    assert.match(graph, /from main after/u)
    for (const internal of [
      'claude-code',
      'cli-bridge',
      'execution',
      'environment',
      'attached',
      'branched at',
    ])
      assert.ok(!graph.includes(internal), `${internal} is on the default graph:\n${graph}`)
    assert.doesNotMatch(graph, /─[^─\s]*[a-z…][^─]*→/u)
    assert.deepEqual(presentableFrameProblems(graph), [], graph)

    // The runs, the execution environment and the relations are one key away.
    terminal.sendInput('d')
    const detailed = await waitForScreen('Claude Code run')
    console.log(`/graph details at 90x24:\n${detailed}`)
    assert.match(detailed, /execution/u)
    assert.match(detailed, /─attached→/u)
  } finally {
    view.stop()
    await done
  }
})
