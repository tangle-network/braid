import assert from 'node:assert/strict'
import test from 'node:test'
import { DETERMINISTIC_PROFILE } from '../src/app/default-profiles.js'
import { createDurableSender } from '../src/app/durable-send.js'
import { pendingAdmissionReceipt } from '../src/app/run-admission.js'
import type { RunExecutionSnapshot } from '../src/app/run-execution-snapshot.js'
import { createBranchId, createConversationId } from '../src/domain/ids.js'
import { initialState } from '../src/domain/state.js'
import { SequenceIds } from '../src/ports/ids.js'

const conversationId = createConversationId('conversation-1')
const branchId = createBranchId('branch-1')

function snapshot(operationId: string, text: string): RunExecutionSnapshot {
  return {
    operationId,
    text,
    conversationId,
    branchId,
    profile: DETERMINISTIC_PROFILE,
  }
}

test('a later send while a run awaits admission queues onto that run', async () => {
  const ids = new SequenceIds()
  let releaseAdmission!: () => void
  const admissionGate = new Promise<void>((resolve) => {
    releaseAdmission = resolve
  })
  const queued: Array<{ operationId: string; text: string; runId: string }> = []
  let state = {
    ...initialState(DETERMINISTIC_PROFILE, { conversationId, branchId }),
    workspace: '/workspace',
  }

  const sender = createDurableSender({
    currentState: () => state,
    ids,
    restartReconciliation: Promise.resolve(),
    transitionTail: () => Promise.resolve(),
    admitPersistedSend: () => undefined,
    requestDigest: (_state: unknown, input: RunExecutionSnapshot) => input.operationId,
    registerAdmission: (runId: string) => {
      const abort = new AbortController()
      return { runId, signal: abort.signal, release: () => undefined }
    },
    sendAsync: async (input: RunExecutionSnapshot, sendIds: { runId: string; turnId: string }) => {
      await admissionGate
      const admission = pendingAdmissionReceipt(input, sendIds.runId, sendIds.turnId)
      return {
        operationId: input.operationId,
        runId: sendIds.runId,
        revision: state.revision,
        replayed: false,
        admission: { ...admission, admissionStatus: 'admitted' },
        completion: Promise.resolve(state),
      }
    },
    queueInput: (input: { operationId: string; text: string; runId: string }) => {
      queued.push(input)
      return {
        operationId: input.operationId,
        runId: input.runId,
        position: queued.length,
        revision: state.revision,
      }
    },
    // The stubs implement only what this path calls.
  } as Parameters<typeof createDurableSender>[0])

  const first = sender(snapshot('op-first', 'start the run'))
  // Before the queue existed this second send threw RUN_ACTIVE and the input was lost.
  const second = sender(snapshot('op-second', 'fleet follow-up'))
  assert.equal(queued.length, 0)
  assert.equal(second.runId, first.runId)
  assert.doesNotThrow(() => second.admission)

  releaseAdmission()
  await first.admissionReady
  await second.admissionReady
  assert.deepEqual(queued, [
    { operationId: 'op-second', text: 'fleet follow-up', runId: first.runId },
  ])
})
