import type { RunAdmissionReceipt } from '../domain/receipts.js'
import { activeRunForBranch, type BraidState } from '../domain/state.js'
import type { IdSource } from '../ports/ids.js'
import type { AdmissionRegistration } from './application-lifecycle.js'
import type { QueueReceipt, SendReceipt } from './application-types.js'
import { AppError } from './errors.js'
import { pendingAdmissionReceipt } from './run-admission.js'
import type { RunExecutionSnapshot } from './run-execution-snapshot.js'

export interface DurableSendInput {
  readonly input: RunExecutionSnapshot
  readonly state: BraidState
  readonly currentState: () => BraidState
  readonly ids: IdSource
  readonly restartReconciliation: Promise<void>
  readonly transitionTail: Promise<void>
  readonly admitPersistedSend: (operationId: string, digest: string) => SendReceipt | undefined
  readonly requestDigest: (state: BraidState, input: RunExecutionSnapshot) => string
  readonly registerAdmission: (runId: string) => AdmissionRegistration
  readonly sendAsync: (
    input: RunExecutionSnapshot,
    ids: { readonly runId: string; readonly turnId: string },
    signal: AbortSignal,
  ) => Promise<SendReceipt>
}

export interface DurableSendRuntime {
  readonly currentState: () => BraidState
  readonly ids: IdSource
  readonly restartReconciliation: Promise<void>
  readonly transitionTail: () => Promise<void>
  readonly admitPersistedSend: (operationId: string, digest: string) => SendReceipt | undefined
  readonly requestDigest: DurableSendInput['requestDigest']
  readonly registerAdmission: DurableSendInput['registerAdmission']
  readonly sendAsync: DurableSendInput['sendAsync']
  /** Used when a later send arrives while an earlier one is still awaiting admission. */
  readonly queueInput: (input: {
    readonly operationId: string
    readonly text: string
    readonly attachments?: NonNullable<RunExecutionSnapshot['attachments']>
    readonly runId: string
  }) => QueueReceipt
}

export interface DurableSender {
  (input: RunExecutionSnapshot): SendReceipt
  pending(operationId: string): RunExecutionSnapshot | undefined
}

interface PendingReservation {
  readonly operationId: string
  readonly input: RunExecutionSnapshot
  readonly digest: string
  readonly receipt: SendReceipt
}

export function createDurableSender(runtime: DurableSendRuntime): DurableSender {
  const pending = new Map<string, PendingReservation>()

  const send = (input: RunExecutionSnapshot): SendReceipt => {
    const state = runtime.currentState()
    const scope = runScope(input)
    const digest = runtime.requestDigest(state, input)
    const persisted = runtime.admitPersistedSend(input.operationId, digest)
    if (persisted) return persisted
    const inFlight =
      [...pending.values()].find((entry) => entry.operationId === input.operationId) ??
      pending.get(scope)
    if (inFlight) {
      if (inFlight.operationId !== input.operationId)
        return queueAfterAwaitingAdmission(runtime, inFlight, input)
      if (inFlight.digest !== digest)
        throw new AppError(
          'OPERATION_CONFLICT',
          `Operation ${input.operationId} was already used with different input`,
        )
      return replayPendingReceipt(inFlight.receipt)
    }

    const receipt = durableSend({
      input,
      state,
      currentState: runtime.currentState,
      ids: runtime.ids,
      restartReconciliation: runtime.restartReconciliation,
      transitionTail: runtime.transitionTail(),
      admitPersistedSend: runtime.admitPersistedSend,
      requestDigest: runtime.requestDigest,
      registerAdmission: runtime.registerAdmission,
      sendAsync: runtime.sendAsync,
    })
    const reservation = { operationId: input.operationId, input, digest, receipt }
    pending.set(scope, reservation)
    const clear = () => {
      if (pending.get(scope) === reservation) pending.delete(scope)
    }
    receipt.admissionReady?.then(clear, clear)
    return receipt
  }
  return Object.assign(send, {
    pending: (operationId: string) =>
      [...pending.values()].find((entry) => entry.operationId === operationId)?.input,
  })
}

/**
 * A later send while admission is still open used to throw RUN_ACTIVE and the TUI opened a
 * blocking modal that dropped fleet input. Queue onto the admitting run once it is durable.
 */
export function queueAfterAwaitingAdmission(
  runtime: Pick<DurableSendRuntime, 'currentState' | 'queueInput'>,
  inFlight: PendingReservation,
  input: RunExecutionSnapshot,
): SendReceipt {
  const runId = inFlight.receipt.runId
  const turnIdPlaceholder = pendingAdmissionReceipt(input, runId, `queued-${input.operationId}`)
  let admission: RunAdmissionReceipt = turnIdPlaceholder
  const ready = inFlight.receipt.admissionReady ?? Promise.resolve()
  const queueTask = ready.then(() => {
    const queued = runtime.queueInput({
      operationId: input.operationId,
      text: input.text,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      runId,
    })
    admission = {
      ...turnIdPlaceholder,
      admissionStatus: 'admitted',
    }
    return queued
  })
  const completion = queueTask.then(async (queued) => {
    if (queued.completion !== undefined) await queued.completion
    return structuredClone(runtime.currentState())
  })
  completion.catch(() => undefined)
  return {
    operationId: input.operationId,
    runId,
    revision: runtime.currentState().revision,
    replayed: false,
    get admission() {
      return admission
    },
    admissionReady: queueTask.then(() => undefined),
    completion,
  }
}

export function durableSend(input: DurableSendInput): SendReceipt {
  const state = input.state
  const digest = input.requestDigest(state, input.input)
  const replay = input.admitPersistedSend(input.input.operationId, digest)
  if (replay) return replay
  const active = activeRunForBranch(state, input.input.conversationId, input.input.branchId)
  if (active)
    throw new AppError(
      'RUN_ACTIVE',
      `Run ${active.id} is still active on this branch; queue the next input explicitly`,
    )
  const runId = input.ids.next('run')
  const turnId = input.ids.next('turn')
  const registration = input.registerAdmission(runId)
  const pending = pendingAdmissionReceipt(input.input, runId, turnId)
  let admission: RunAdmissionReceipt = pending
  const admissionTask = input.restartReconciliation
    .then(() => input.transitionTail)
    .then(() => assertAdmissionActive(registration.signal))
    .then(() => input.sendAsync(input.input, { runId, turnId }, registration.signal))
    .then((result) => {
      assertAdmissionActive(registration.signal)
      admission = result.admission
      return result
    })
    .catch((error: unknown) => {
      admission = {
        ...pending,
        admissionStatus: 'unavailable',
      }
      throw error
    })
    .finally(() => {
      registration.release(admission.admissionStatus === 'unavailable')
    })
  const task = admissionTask.then((result) => result.completion)
  task.catch(() => undefined)
  return {
    operationId: input.input.operationId,
    runId,
    revision: state.revision,
    replayed: false,
    get admission() {
      return admission
    },
    admissionReady: admissionTask.then(() => undefined),
    completion: task.then(() => structuredClone(input.currentState())),
  }
}

function assertAdmissionActive(signal: AbortSignal): void {
  if (signal.aborted)
    throw new AppError('APPLICATION_CLOSING', 'Braid is closing and cannot materialize a run')
}

function replayPendingReceipt(receipt: SendReceipt): SendReceipt {
  return {
    operationId: receipt.operationId,
    runId: receipt.runId,
    revision: receipt.revision,
    replayed: true,
    get admission() {
      return receipt.admission
    },
    ...(receipt.admissionReady === undefined ? {} : { admissionReady: receipt.admissionReady }),
    completion: receipt.completion,
  }
}

function runScope(input: RunExecutionSnapshot): string {
  return `${input.conversationId}\u0000${input.branchId}`
}
