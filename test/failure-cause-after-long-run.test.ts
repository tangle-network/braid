import assert from 'node:assert/strict'
import test from 'node:test'
import { DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import type { BraidEvent } from '../src/domain/events.js'
import {
  createConversationId,
  createEventId,
  createMessageId,
  createMessagePartId,
  createOperationId,
  createRunId,
  createTurnId,
} from '../src/domain/ids.js'
import { runOutcomeDetail } from '../src/domain/provider-values.js'
import { MASKED_COPY_NOT_SENT, QUEUED_NOT_SENT } from '../src/domain/recovered-message.js'
import { replayEvents } from '../src/domain/reducer.js'
import { initialState } from '../src/domain/state.js'

const AT = '2026-12-23T11:33:29.779Z'
const runId = createRunId('run-failure-cause')
// What the Bridge sent for run_86500129, a fleet lane whose supervisor read "no cause was
// recorded" because its long output had already spent the run's 512 KiB content bound.
const CAUSE =
  '[ { "code": "custom", "path": [ "part", "state", "output" ], "message": "event content exceeds its serialized byte bound or is not finite JSON" } ]'

const LONG_TEXT = Array.from(
  { length: 9 },
  (_, index): BraidEvent => ({
    kind: 'run.text.delta',
    runId,
    text: 'x'.repeat(64 * 1024),
    provider: provider(index + 1),
  }),
)

function afterLongOutput(output: readonly BraidEvent[], ending: BraidEvent) {
  const events: BraidEvent[] = [
    { kind: 'workspace.opened', workspace: '/workspace/failure-cause' },
    {
      kind: 'run.requested',
      operationId: createOperationId('operation-failure-cause'),
      runId,
      turnId: createTurnId('turn-failure-cause'),
      userMessageId: createMessageId('message-failure-cause-user'),
      assistantMessageId: createMessageId('message-failure-cause-assistant'),
      text: 'edit a very large file',
    },
    ...output,
    ending,
  ]
  const state = replayEvents(
    initialState(DETERMINISTIC_PROFILE, {
      conversationId: createConversationId('conversation-failure-cause'),
    }),
    events.map((event, index) => ({
      eventId: createEventId(`event-failure-cause-${index + 1}`),
      sequence: index + 1,
      revision: index + 1,
      occurredAt: AT,
      event,
    })),
  )
  const run = state.runs.find((candidate) => candidate.id === runId)
  assert.ok(run)
  assert.equal(run.contentTruncated, true, 'the output alone must spend the content bound')
  return { run, message: state.messages.find((candidate) => candidate.role === 'assistant') }
}

function provider(sequence: number) {
  return { eventId: `provider-${sequence}`, providerSequence: sequence, receivedAt: AT }
}

test('a run that spent its content bound still says why its provider reported it failed', () => {
  const { run } = afterLongOutput(LONG_TEXT, {
    kind: 'run.status.changed',
    runId,
    status: 'failed',
    detail: CAUSE,
    provider: provider(10),
  })
  assert.equal(runOutcomeDetail(run), CAUSE)
})

test('a run that spent its content bound keeps the code and reason of its final result', () => {
  const { run } = afterLongOutput(LONG_TEXT, {
    kind: 'run.finished',
    runId,
    status: 'failed',
    finalText: '',
    usage: { input: 1, output: 2 },
    error: 'RUNTIME_FINAL_ERROR',
    reason: CAUSE,
    provider: provider(10),
  })
  assert.equal(run.error, 'RUNTIME_FINAL_ERROR')
  assert.equal(runOutcomeDetail(run), CAUSE)
})

test('a run that spent its content bound still says that a waiting message was never sent', () => {
  const { message } = afterLongOutput(LONG_TEXT, {
    kind: 'run.warning',
    runId,
    code: QUEUED_NOT_SENT,
    message: `${MASKED_COPY_NOT_SENT}\n\nThen sign in with [redacted secret]`,
    provider: provider(10),
  })
  const line = message?.parts.find((part) => part.kind === 'warning')?.text ?? ''
  assert.ok(line.startsWith(MASKED_COPY_NOT_SENT), `the line reads: ${JSON.stringify(line)}`)
})

test('a run whose tools filled their share still shows its answer', () => {
  const { message } = afterLongOutput(
    Array.from(
      { length: 9 },
      (_, index): BraidEvent => ({
        kind: 'run.tool.result',
        runId,
        partId: createMessagePartId(`part-tool-${index + 1}`),
        toolName: 'read',
        result: 'x'.repeat(64 * 1024),
        provider: provider(index + 1),
      }),
    ),
    {
      kind: 'run.finished',
      runId,
      status: 'completed',
      finalText: 'All nine files are fixed.',
      usage: { input: 1, output: 2 },
      provider: provider(10),
    },
  )
  assert.equal(message?.text, 'All nine files are fixed.')
})
