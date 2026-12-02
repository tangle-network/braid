import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createBraidApplication } from '../src/app/composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import type { ExecuteTurnInput, ExecutionPort } from '../src/ports/execution.js'
import { contextTransferBridge } from './support/context-transfer-bridge.js'

const AT = '2026-12-02T00:00:00.000Z'
const BRIDGE: ConnectionRecord = {
  id: createConnectionId('connection-switch-bridge'),
  kind: 'cli-bridge',
  name: 'CLI Bridge',
  providerOptions: { transport: 'local' },
  createdAt: AT,
  updatedAt: AT,
  lastHealth: { status: 'unknown' },
}
const OPENCODE = { runner: 'opencode', model: 'zai-coding-plan/glm-5.4' } as const

async function bridgeApp(execution: ExecutionPort) {
  const app = createBraidApplication({ fixture: 'deterministic', execution })
  app.initialize('/workspace')
  await app.configuration.selectConnection({
    connection: BRIDGE,
    operation: {
      id: createOperationId('operation-select-switch-bridge'),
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
    operationId: 'operation-runner-claude',
    runner: 'claude-code',
    model: 'sonnet',
  })
  return app
}

async function dispatchSend(app: BraidApplication, operationId: string, text: string) {
  const result = await createApplicationUiController(app).dispatch({
    type: 'send',
    operationId,
    text,
  })
  // The run's completion settles its durable effect, which a repeated send replays.
  if (result.kind === 'accepted') {
    await result.completion
    await app.waitForIdle()
  }
  return result
}

/** A Claude Code coding turn: it thinks, runs a tool, and answers. */
async function* claudeTurn(input: ExecuteTurnInput, extra: BraidRuntimeEvent[] = []) {
  yield { type: 'reasoning_delta', text: 'PRIVATE_THINKING about the word.' } as BraidRuntimeEvent
  yield {
    type: 'tool_call',
    toolName: 'Bash',
    toolCallId: `${input.runId}-call`,
    args: { command: 'echo heron' },
  } as BraidRuntimeEvent
  yield {
    type: 'tool_result',
    toolName: 'Bash',
    toolCallId: `${input.runId}-call`,
    result: 'heron',
  } as BraidRuntimeEvent
  yield* extra
  yield { type: 'text_delta', text: 'I will remember heron.' } as BraidRuntimeEvent
  yield {
    type: 'final',
    task: { id: input.runId, intent: input.text },
    status: 'completed',
    reason: 'completed',
    text: 'I will remember heron.',
    timestamp: AT,
  } as BraidRuntimeEvent
}

test('a runner and model switch carries the conversation into the new agent before its turn', async () => {
  const bridge = contextTransferBridge((input) =>
    input.profile.harness === 'claude-code' ? claudeTurn(input) : undefined,
  )
  const app = await bridgeApp(bridge.execution)
  try {
    const first = await dispatchSend(app, 'operation-heron', 'remember the word heron')
    assert.equal(first.kind, 'accepted')
    assert.equal(app.state().runs.at(-1)?.status, 'completed')

    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-runner-opencode',
      runner: OPENCODE.runner,
    })
    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-model-glm',
      model: OPENCODE.model,
    })
    assert.deepEqual(createApplicationUiController(app).view().capabilities['run.send'], {
      available: true,
      source: 'provider',
    })
    const switched = await dispatchSend(app, 'operation-recall', 'what word did I ask you to keep?')
    assert.equal(switched.kind, 'accepted', JSON.stringify(switched))

    // One transfer, accepted by Braid's policy, carrying the first turn's user and assistant text.
    assert.equal(bridge.transfers.length, 1)
    const transfer = bridge.transfers[0]
    assert.ok(transfer !== undefined)
    assert.equal(transfer.acceptance.acceptedBy, 'policy')
    assert.equal(transfer.acceptance.planDigest, transfer.plan.digest)
    assert.equal(transfer.plan.destination.runner, OPENCODE.runner)
    assert.equal(transfer.plan.destination.model, OPENCODE.model)

    // The OpenCode turn ran in the transferred session with the conversation imported.
    const turn = bridge.turns[1]
    assert.equal(turn?.runner, OPENCODE.runner)
    assert.equal(turn?.text, 'what word did I ask you to keep?')
    const receipt = bridge.receipts[0]
    assert.ok(receipt?.status === 'accepted')
    assert.equal(turn?.sessionId, receipt.sessionId)
    const imported = turn?.imported ?? []
    assert.ok(
      imported.some(
        (message) => message.role === 'user' && /remember the word heron/u.test(message.text),
      ),
      JSON.stringify(imported),
    )
    assert.ok(
      imported.some(
        (message) => message.role === 'assistant' && /I will remember heron/u.test(message.text),
      ),
      JSON.stringify(imported),
    )
    // The policy accepted exactly the standard conversions: the tool part as text, reasoning omitted.
    const changed = transfer.plan.messages.flatMap((message) =>
      message.parts.filter((part) => part.action !== 'include').map((part) => part.action),
    )
    assert.deepEqual([...changed].sort(), ['omit', 'transform'])
    assert.doesNotMatch(JSON.stringify(imported), /PRIVATE_THINKING/u)

    // The run, the operation and the graph record the transfer.
    const run = app.state().runs.at(-1)
    assert.equal(run?.status, 'completed')
    assert.equal(run?.receipt.requested.runner, OPENCODE.runner)
    assert.deepEqual(run?.receipt.requested.portableContextTransferReceipt, receipt)
    const handoff = app
      .state()
      .operations.find(
        (operation) =>
          operation.kind === 'conversation-fork' && operation.result?.kind === 'handoff',
      )
    assert.equal(handoff?.status, 'acknowledged')
    assert.equal(handoff?.result?.branchId, app.state().branchId)
    assert.ok(app.state().graphEdges.some((edge) => edge.kind === 'handed_off'))

    // The transcript says plainly where the turn continued.
    const messages = createApplicationUiController(app).view().messages
    const continued = messages.filter((message) => message.continuedOn !== undefined)
    assert.deepEqual(
      continued.map((message) => message.continuedOn),
      ['Continued on OpenCode with this conversation'],
    )

    // Repeating the send operation replays it; nothing transfers twice.
    const repeated = app.send({
      operationId: 'operation-recall',
      text: 'what word did I ask you to keep?',
    })
    assert.equal(repeated.runId, run?.id)
    assert.equal(bridge.transfers.length, 1)

    // The next OpenCode turn continues the transferred session.
    await dispatchSend(app, 'operation-next', 'and spell it backwards')
    assert.equal(bridge.transfers.length, 1)
    assert.equal(bridge.turns[2]?.sessionId, receipt.sessionId)
    assert.equal(bridge.turns[2]?.imported, undefined)
  } finally {
    await app.close()
  }
})

test('a switch that would drop part of the conversation is refused with the plain reason', async () => {
  const bridge = contextTransferBridge((input) =>
    input.profile.harness === 'claude-code'
      ? claudeTurn(input, [
          // An artifact with no portable location cannot reach another agent.
          { type: 'artifact', artifactId: 'artifact-notes', name: 'notes.md' } as BraidRuntimeEvent,
        ])
      : undefined,
  )
  const app = await bridgeApp(bridge.execution)
  try {
    await dispatchSend(app, 'operation-heron', 'remember the word heron')
    await app.conversations.branches.setRunOverrides({
      operationId: 'operation-runner-opencode',
      ...OPENCODE,
    })
    const reason =
      "1 part of this conversation can't be carried to OpenCode; use /fork --runner opencode to preview what carries over"
    assert.deepEqual(createApplicationUiController(app).view().capabilities['run.send'], {
      available: false,
      source: 'provider',
      reason,
    })
    const runs = app.state().runs.length
    const result = await dispatchSend(app, 'operation-recall', 'what word did I ask you to keep?')
    assert.deepEqual(result, { kind: 'unavailable', code: 'CONTEXT_TRANSFER_UNAVAILABLE', reason })
    assert.equal(bridge.transfers.length, 0)
    assert.equal(app.state().runs.length, runs)
    assert.equal(bridge.turns.length, 1)
  } finally {
    await app.close()
  }
})
