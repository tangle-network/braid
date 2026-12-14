/**
 * A model change in the middle of a conversation on a CLI Bridge connection: the production
 * composition and the published provider against a CLI Bridge server. No model is called.
 *
 * The server behaves as cli-bridge does: a session a context transfer creates belongs to the API
 * of one process per turn, and the live session API refuses that id with 409. A route that keeps
 * the runner in one live session therefore cannot run a carried conversation, and Braid must say
 * so before it transfers anything. A route of one process per turn keeps the switch, and so does a
 * conversation carried in from another runner: it runs in the environment the transfer attached,
 * one process per turn.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createBraidApplication } from '../src/app/composition.js'
import { MemoryJournal } from '../src/app/journal.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import { FixedClock } from '../src/ports/clock.js'
import { SequenceIds } from '../src/ports/ids.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

type Bridge = Awaited<ReturnType<typeof startRuntimeBridgeServer>>

const AT = '2026-12-01T00:00:00.000Z'
const REFUSAL =
  "Claude Code on local bridge runs this conversation as one live session, and a live session can't change its model yet. " +
  'Start a new conversation to use opus (/new), or set the model back to sonnet (/model sonnet) to continue this one'

async function bridgeApp(bridge: Bridge): Promise<BraidApplication> {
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
  app.initialize('/workspace')
  await app.configuration.selectConnection({
    connection,
    operation: {
      id: createOperationId('operation-select-local-bridge'),
      kind: 'connection-change',
      requestDigest: canonicalDigest({ command: 'select_connection', connectionId: connection.id }),
      status: 'acknowledged',
      target: { kind: 'connection', id: connection.id },
      result: { connectionId: connection.id },
      createdAt: AT,
      updatedAt: AT,
      acknowledgedAt: AT,
    },
  })
  return app
}

async function dispatchSend(app: BraidApplication, operationId: string, text: string) {
  const result = await createApplicationUiController(app).dispatch({
    type: 'send',
    operationId,
    text,
  })
  // The run's completion settles its durable effect.
  if (result.kind === 'accepted') {
    await result.completion
    await app.waitForIdle()
  }
  return result
}

/** What the last send led to, cut around the Bridge's own refusal when there is one. */
function whatHappened(app: BraidApplication, bridge: Bridge, result: unknown): string {
  const dump = JSON.stringify({
    result,
    identityConflicts: bridge.identityConflicts,
    contextTransfers: bridge.contextTransfers.length,
    runs: app.state().runs.slice(-1),
    messages: app.state().messages.slice(-2),
  })
  const at = ['legacy session API', 'does not advertise']
    .map((marker) => dump.indexOf(marker))
    .reduce((found, index) => (found === -1 ? index : found), -1)
  return at === -1 ? dump.slice(0, 2500) : dump.slice(Math.max(0, at - 600), at + 300)
}

test('a model change on a live Claude Code session is refused before anything is transferred', async () => {
  const bridge = await startRuntimeBridgeServer({
    responseText: 'I will remember heron.',
    nativeRetainedBackends: ['claude-code'],
    importedSessionsAreOneShot: true,
  })
  const app = await bridgeApp(bridge)
  try {
    const first = await dispatchSend(app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', whatHappened(app, bridge, first))
    assert.equal(app.state().runs.at(-1)?.status, 'completed', whatHappened(app, bridge, first))
    assert.equal(bridge.sessions.length, 1, 'the first turn runs in one live session')

    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-model-opus',
      model: 'opus',
    })
    const availability = createApplicationUiController(app).view().capabilities['run.send']
    const runs = app.state().runs.length
    const refused = await dispatchSend(app, 'operation-recall', 'what word did I ask you to keep?')
    if (refused.kind !== 'unavailable')
      assert.fail(
        `the turn on the other model was not refused; ${whatHappened(app, bridge, refused)}`,
      )
    assert.deepEqual(refused, {
      kind: 'unavailable',
      code: 'CONTEXT_TRANSFER_UNAVAILABLE',
      reason: REFUSAL,
    })
    // The composer says the same before anything is sent.
    assert.deepEqual(availability, { available: false, source: 'provider', reason: REFUSAL })
    // Nothing reached the Bridge: no transfer, no second session, no turn.
    assert.deepEqual(bridge.contextTransfers, [])
    assert.deepEqual(bridge.identityConflicts, [])
    assert.equal(bridge.sessions.length, 1)
    assert.equal(bridge.requests.length, 1)
    assert.equal(app.state().runs.length, runs)

    // The way back the message names: with its own model again, the conversation may send.
    // (This server cannot serve a second turn of a live session, so the turn itself is not sent.)
    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-model-sonnet',
      model: 'sonnet',
    })
    const back = createApplicationUiController(app).view().capabilities['run.send']
    assert.notEqual(back?.available, false, JSON.stringify(back))
    assert.deepEqual(bridge.contextTransfers, [])
  } finally {
    await app.close()
    await bridge.close()
  }
})

test('a model change where each turn is its own process still carries the conversation over', async () => {
  const bridge = await startRuntimeBridgeServer({
    responseText: 'I will remember heron.',
    importedSessionsAreOneShot: true,
  })
  const app = await bridgeApp(bridge)
  try {
    const first = await dispatchSend(app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', whatHappened(app, bridge, first))
    assert.equal(app.state().runs.at(-1)?.status, 'completed', whatHappened(app, bridge, first))
    assert.equal(bridge.sessions.length, 0, 'no live session on this route')

    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-model-opus',
      model: 'opus',
    })
    const availability = createApplicationUiController(app).view().capabilities['run.send']
    assert.notEqual(availability?.available, false, JSON.stringify(availability))
    const switched = await dispatchSend(app, 'operation-recall', 'what word did I ask you to keep?')
    assert.equal(switched.kind, 'accepted', whatHappened(app, bridge, switched))
    assert.equal(bridge.contextTransfers.length, 1, whatHappened(app, bridge, switched))
    assert.deepEqual(bridge.identityConflicts, [])
    assert.equal(app.state().runs.at(-1)?.status, 'completed', whatHappened(app, bridge, switched))
    assert.equal(bridge.requests.at(-1)?.body.model, 'claude-code/opus')
  } finally {
    await app.close()
    await bridge.close()
  }
})

test('a conversation carried onto a live Claude Code route keeps running, one process per turn and without prompts', async () => {
  // OpenCode runs each turn as its own process; Claude Code keeps one live session and advertises
  // a permission prompt. The carried conversation runs in the environment the transfer attached,
  // whose own document has neither, so Braid asks for no prompt and records no live session.
  const bridge = await startRuntimeBridgeServer({
    responseText: 'I will remember heron.',
    nativeRetainedBackends: ['claude-code'],
    importedSessionsAreOneShot: true,
  })
  const app = await bridgeApp(bridge)
  try {
    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-runner-opencode',
      runner: 'opencode',
      model: 'zai-coding-plan/glm-5.4',
    })
    const first = await dispatchSend(app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted', whatHappened(app, bridge, first))
    assert.equal(app.state().runs.at(-1)?.status, 'completed', whatHappened(app, bridge, first))
    assert.equal(bridge.sessions.length, 0, 'OpenCode runs each turn as its own process')

    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-runner-claude-code',
      runner: 'claude-code',
      model: 'sonnet',
    })
    const switched = await dispatchSend(app, 'operation-recall', 'what word did I ask you to keep?')
    assert.equal(switched.kind, 'accepted', whatHappened(app, bridge, switched))
    assert.equal(bridge.contextTransfers.length, 1, whatHappened(app, bridge, switched))
    const carried = app.state().runs.at(-1)
    assert.equal(carried?.status, 'completed', whatHappened(app, bridge, switched))
    assert.equal(bridge.requests.at(-1)?.body.model, 'claude-code/sonnet')
    assert.equal(bridge.requests.at(-1)?.session, undefined, 'the carried turn is one process')
    assert.deepEqual(carried?.receipt.requested.interactions ?? {}, {}, 'no prompt was asked for')
    assert.equal(carried?.capabilities.environment?.nativeContinuation, undefined)
    assert.equal(carried?.capabilities.environment?.interactions, undefined)

    const next = await dispatchSend(app, 'operation-again', 'say it once more')
    assert.equal(next.kind, 'accepted', whatHappened(app, bridge, next))
    assert.equal(app.state().runs.at(-1)?.status, 'completed', whatHappened(app, bridge, next))
    assert.equal(bridge.requests.at(-1)?.session, undefined, 'the next turn is one process too')
    assert.deepEqual(bridge.identityConflicts, [], 'the live session API was never asked')
    assert.equal(bridge.sessions.length, 0)
    assert.equal(bridge.contextTransfers.length, 1)
  } finally {
    await app.close()
    await bridge.close()
  }
})
