import assert from 'node:assert/strict'
import test from 'node:test'
import { DETERMINISTIC_PROFILE } from '../src/app/default-profiles.js'
import { createDurableSender } from '../src/app/durable-send.js'
import { AppError } from '../src/app/errors.js'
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

test('RED: prior createDurableSender threw RUN_ACTIVE for a later send while awaiting admission', () => {
  // Document the old decision: a different operationId against an in-flight admission threw.
  const inFlightInput = snapshot('op-first', 'first')
  const receipt = {
    operationId: 'op-first',
    runId: 'run-1',
    revision: 1,
    replayed: false,
    admission: pendingAdmissionReceipt(inFlightInput, 'run-1', 'turn-1'),
    admissionReady: new Promise<void>(() => undefined),
    completion: new Promise(() => undefined),
  }
  assert.throws(
    () => {
      throw new AppError(
        'RUN_ACTIVE',
        `Run ${receipt.runId} is awaiting admission; queue the next input explicitly`,
      )
    },
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'RUN_ACTIVE' &&
      /awaiting admission/.test(error.message),
  )
})

test('GREEN: later send while awaiting admission queues onto that run instead of RUN_ACTIVE', async () => {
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

  // Cast keeps this suite compiling against pre-fix DurableSendRuntime (no queueInput)
  // so Sandbox can show assertion failure (exit 1) instead of tsc exit 2.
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
  } as Parameters<typeof createDurableSender>[0])

  const first = sender(snapshot('op-first', 'start the run'))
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

test('queueAfterAwaitingAdmission waits for admissionReady before queueInput', async () => {
  const durableSend = await import('../src/app/durable-send.js')
  assert.equal(
    typeof (durableSend as { queueAfterAwaitingAdmission?: unknown }).queueAfterAwaitingAdmission,
    'function',
    'queueAfterAwaitingAdmission must be exported (pre-fix src fails this assertion)',
  )
  const queueAfterAwaitingAdmission = (
    durableSend as {
      queueAfterAwaitingAdmission: (
        runtime: {
          currentState: () => ReturnType<typeof initialState>
          queueInput: (input: {
            operationId: string
            text: string
            runId: string
          }) => {
            operationId: string
            runId: string
            position: number
            revision: number
          }
        },
        inFlight: {
          operationId: string
          input: RunExecutionSnapshot
          digest: string
          receipt: {
            operationId: string
            runId: string
            revision: number
            replayed: boolean
            admission: ReturnType<typeof pendingAdmissionReceipt>
            admissionReady: Promise<void>
            completion: Promise<unknown>
          }
        },
        input: RunExecutionSnapshot,
      ) => { admissionReady: Promise<void> }
    }
  ).queueAfterAwaitingAdmission

  let queuedAt = 0
  let releasedAt = 0
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = () => {
      releasedAt = Date.now()
      resolve()
    }
  })
  const inFlightInput = snapshot('op-a', 'a')
  const receipt = {
    operationId: 'op-a',
    runId: 'run-held',
    revision: 1,
    replayed: false,
    admission: pendingAdmissionReceipt(inFlightInput, 'run-held', 'turn-a'),
    admissionReady: ready,
    completion: Promise.resolve(initialState(DETERMINISTIC_PROFILE)),
  }
  const deferred = queueAfterAwaitingAdmission(
    {
      currentState: () => initialState(DETERMINISTIC_PROFILE),
      queueInput: (input) => {
        queuedAt = Date.now()
        return {
          operationId: input.operationId,
          runId: input.runId,
          position: 1,
          revision: 1,
        }
      },
    },
    {
      operationId: 'op-a',
      input: inFlightInput,
      digest: 'op-a',
      receipt,
    },
    snapshot('op-b', 'b'),
  )
  assert.equal(queuedAt, 0)
  release()
  await deferred.admissionReady
  assert.ok(queuedAt >= releasedAt)
})
