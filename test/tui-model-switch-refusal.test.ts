/**
 * What a person reads at 80x24 when they change the model of a conversation a CLI Bridge runs as
 * one live Claude Code session: the real terminal app over a virtual terminal and the production
 * composition, with a CLI Bridge server as the runtime fixture. No model is called.
 *
 * The send must be refused in the terminal with the whole reason and both ways forward, the typed
 * text must stay in the composer, and nothing may reach the Bridge.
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

const AT = '2026-12-01T00:00:00.000Z'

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

test('a model change on a live CLI Bridge session says why the send is unavailable at 80x24', async () => {
  const bridge = await startRuntimeBridgeServer({
    responseText: 'I will remember heron.',
    nativeRetainedBackends: ['claude-code'],
    importedSessionsAreOneShot: true,
  })
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-local-bridge'),
    kind: 'cli-bridge',
    name: 'local bridge',
    endpoint: bridge.endpoint,
    providerOptions: { transport: 'local' },
    createdAt: AT,
    updatedAt: AT,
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
    'model-switch-refusal',
    process.env.BRAID_MODEL_SWITCH_CAPTURE_ROOT,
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
    nextOperationId: () => `operation-model-switch-${++operation}`,
  })
  const screen = (): string => terminal.getViewport().join('\n')
  /** The screen as running text: frame characters dropped, wrapped lines joined. */
  const text = (): string =>
    screen()
      .replace(/[^\p{L}\p{N}\p{P}\p{Zs}\n]/gu, ' ')
      .replace(/[│|]/gu, ' ')
      .replace(/\s+/gu, ' ')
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
        createdAt: AT,
        updatedAt: AT,
        acknowledgedAt: AT,
      },
    })
    const done = view.start()
    try {
      await terminal.waitForRender()
      terminal.sendInput('Remember the word heron.')
      terminal.sendInput('\r')
      await waitUntil(() => app.state().runs[0]?.complete === true, 'the first turn', screen)
      await app.waitForIdle()
      await terminal.waitForRender()
      assert.equal(app.state().runs[0]?.status, 'completed', screen())
      assert.equal(bridge.sessions.length, 1, 'the first turn runs in one live session')
      await recording.frame('first-turn-on-sonnet')

      // The model is changed for this conversation, as `/model opus` does.
      await app.conversations.branches.setRunOverrides({
        operationId: 'operation-model-opus',
        model: 'opus',
      })
      terminal.sendInput('What word did I ask you to keep?')
      terminal.sendInput('\r')
      await waitUntil(() => text().includes('Send unavailable'), 'the refusal', screen)
      await terminal.waitForRender()
      // The whole reason and both ways forward are on screen, wrapped inside 80 columns.
      assert.ok(text().includes('runs this conversation as one live session'), screen())
      assert.ok(text().includes("a live session can't change its model yet"), screen())
      assert.ok(text().includes('Start a new conversation to use opus (/new)'), screen())
      assert.ok(text().includes('set the model back to sonnet (/model sonnet)'), screen())
      for (const line of terminal.getViewport()) {
        assert.ok(line.length <= 80, `no row passes 80 columns: ${line}`)
      }
      await recording.frame('send-unavailable-says-why')
      // Nothing reached the Bridge and no run began.
      assert.deepEqual(bridge.contextTransfers, [])
      assert.equal(bridge.sessions.length, 1)
      assert.equal(app.state().runs.length, 1)

      // Closing the notice leaves the typed text in the composer.
      terminal.sendInput('\u001b')
      await terminal.waitForRender()
      await waitUntil(
        () => /What word did I ask you to keep\?/u.test(screen()),
        'the typed text back in the composer',
        screen,
      )
      await recording.frame('typed-text-kept')
      await recording.finish(
        'A model change on a live CLI Bridge session: why the send is unavailable, at 80x24',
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
