/**
 * What a Claude Code turn on a CLI Bridge connection cost, as a person reads it at 80x24: the
 * real terminal app over a virtual terminal and the production composition, with a CLI Bridge
 * server as the runtime fixture. No model is called.
 *
 * The Bridge names the runner's own price beside `cost_known: false`. It must reach the status
 * line and the run summary as an estimate, with the words that say a subscription seat is not
 * billed per token, and never as spend.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import { MemoryJournal } from '../src/app/journal.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import { FixedClock } from '../src/ports/clock.js'
import { SequenceIds } from '../src/ports/ids.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

const ESTIMATE_NOTE = 'estimate, not a bill; a subscription seat is not billed per token'

async function waitUntil(
  predicate: () => boolean,
  what: string,
  screen: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for ${what}; screen:\n${screen()}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('a CLI Bridge turn whose runner names an estimate shows it as an estimate at 80x24', async () => {
  const bridge = await startRuntimeBridgeServer({
    responseText: 'The slug keeps its hyphens now.',
    estimatedCostUsd: 0.4231,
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
  const recording = new FlowRecording(
    'bridge-cost-estimate',
    process.env.BRAID_BRIDGE_COST_CAPTURE_ROOT,
    80,
    24,
  )
  const { terminal } = recording
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-bridge-cost-${++operation}`,
  })
  const screen = (): string => terminal.getViewport().join('\n')
  /** The status row: the one row that names the profile beside the composer. */
  const statusRow = (): string =>
    terminal
      .getViewport()
      .filter((line) => line.includes(' · '))
      .at(-1) ?? ''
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
      await terminal.waitForRender()
      terminal.sendInput('Keep the hyphens in the slug.')
      terminal.sendInput('\r')
      await waitUntil(() => app.state().runs[0]?.complete === true, 'the Bridge turn', screen)
      await app.waitForIdle()
      await terminal.waitForRender()
      assert.equal(app.state().runs[0]?.status, 'completed', screen())
      assert.equal(bridge.requests[0]?.body.model, 'claude-code/sonnet', screen())

      // The status line: the Bridge's amount is marked as an estimate. At 80 columns the profile,
      // model and connection leave no room for the few words on who is not billed; the run
      // summary below carries them in full.
      await waitUntil(() => /~\$0\.42 est\./u.test(statusRow()), 'the estimate', screen)
      assert.match(statusRow(), /local bridge\s+~\$0\.42 est\.$/u)
      // Nowhere on the screen does the amount stand as plain spend.
      assert.doesNotMatch(screen(), /(?<!~)\$0\.42/u)
      for (const line of terminal.getViewport()) {
        assert.ok(line.length <= 80, `no row passes 80 columns: ${line}`)
      }
      await recording.frame('bridge-estimate-on-the-status-line')

      // The run summary: F2 opens activity, Tab the runs, Enter the focused run's details.
      terminal.sendInput('\u001bOQ')
      await terminal.waitForRender()
      terminal.sendInput('\t')
      await terminal.waitForRender()
      terminal.sendInput('\r')
      await terminal.waitForRender()
      // The details are longer than 24 rows; page down until the cost row is on screen.
      let summary = screen()
      for (let page = 0; page < 12 && !screen().includes(`cost: ${ESTIMATE_NOTE}`); page += 1) {
        terminal.sendInput('\u001b[6~')
        await terminal.waitForRender()
        summary += `\n${screen()}`
      }
      assert.ok(
        screen().includes(`cost: ${ESTIMATE_NOTE}`),
        `the run summary says what the estimate is, on one row:\n${summary}`,
      )
      assert.match(summary, /~\$0\.4231 est\./u)
      await recording.frame('bridge-run-summary-names-the-estimate')
      terminal.sendInput('\u001b')
      terminal.sendInput('\u001b')
      await terminal.waitForRender()
      await recording.finish(
        'Cost on a CLI Bridge: the runner estimate on the status line at 80x24',
      )
    } finally {
      view.stop()
      await done
    }
  } finally {
    await app.close()
    await bridge.close()
  }
})
