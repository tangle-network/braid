import { QUEUED_NOT_SENT } from '../domain/recovered-message.js'
import { UNKNOWN_TURN_USAGE } from '../domain/run-usage.js'
import { type BraidRuntimeEvent, isRuntimeEventEnvelope } from '../domain/runtime-events.js'
import { activeRunForBranch, type BraidRun, type QueuedInput } from '../domain/state.js'
import {
  type ExecuteTurnInput,
  isNativeContinuationRefusal,
  RunStartRefusedError,
} from '../ports/execution.js'
import type { ExecutionRunPort, SendAccess } from './application-ports.js'
import { AppError } from './errors.js'
import { freshSessionAfterFailureNotice } from './native-continuation-refusal.js'
import { runtimeFailure } from './provider-values.js'
import { askDelivery } from './queued-delivery-outcome.js'
import {
  isDelivered,
  isUnconfirmed,
  queuedMessage,
  refuseQueuedInput,
  settleDelivered,
} from './queued-input.js'
import { continueNative } from './run-admission-continuation.js'
import {
  continuesFromObservedBoundary,
  freshSessionAfterFailure,
  nativeContinuationSource,
  sessionEnvironmentInput,
} from './run-continuation.js'
import { eventIdFor, providerMeta } from './run-event-mapper.js'
import type { RunExecutionSnapshot } from './run-execution-snapshot.js'
import { continuesTerminal, recoverPendingFinal } from './run-final-recovery.js'
import { coalesceReadyEvents } from './run-stream-coalescing.js'
import {
  continueAfterOwnTurn,
  finishRefusedContinuation,
  selectedConfiguration,
} from './run-refused-continuation.js'
import { reconnectRun } from './run-replay.js'
import { commitRequiredRecovery } from './run-required-commit.js'
import { recordRunnerCommands } from './run-runner-commands.js'
import {
  dispatchLimitMs,
  endsProviderRun,
  IdleArm,
  pumpWithIdleBound,
  resultIdleMs,
  stallDetail,
  streamIdleMs,
} from './run-stall.js'

export async function executeRun(
  context: ExecutionRunPort,
  input: RunExecutionSnapshot,
  admission: import('../domain/receipts.js').RunAdmissionReceipt,
  abort: AbortController,
): Promise<void> {
  let terminalSeen = false
  // Set when a provider status frame made the run terminal before the stream's final event.
  let awaitingFinal = false
  let eventSequence = 0
  const idle = new IdleArm()
  // When the provider last showed the run alive: its admission, then each event it sent.
  let providerActiveAt: number | undefined
  try {
    const currentRun = context.currentState().runs.find((run) => run.id === admission.runId)
    const runtimeInput: ExecuteTurnInput = {
      operationId: input.operationId,
      runId: admission.runId,
      turnId: admission.turnId,
      text: input.text,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      profile: input.profile,
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      interactions: admission.requested.interactions ?? {},
      ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
      ...(input.expectedConnectionDigest === undefined
        ? {}
        : { expectedConnectionDigest: input.expectedConnectionDigest }),
      ...(admission.requested.workspaceRequest === undefined
        ? {}
        : { workspaceRequest: admission.requested.workspaceRequest }),
      ...(admission.requested.workspaceRoot === undefined
        ? {}
        : { workspaceRoot: admission.requested.workspaceRoot }),
      signal: abort.signal,
      dispatchLimitMs: dispatchLimitMs(context.execution),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...sessionEnvironmentInput(context.currentState(), input.sessionId),
      ...(admission.requested.nativeSessionId === undefined
        ? {}
        : { nativeSessionId: admission.requested.nativeSessionId }),
      ...(currentRun?.lastCursor === undefined ? {} : { after: currentRun.lastCursor }),
      ...(currentRun === undefined ? {} : { afterSequence: currentRun.lastProviderSequence }),
      ...(input.contextPlan === undefined
        ? input.portableContextPlan === undefined
          ? {}
          : { contextBoundary: input.portableContextPlan.digest }
        : { contextBoundary: input.contextPlan.digest }),
      ...(input.portableContextTransferRequest === undefined
        ? {}
        : { contextTransfer: input.portableContextTransferRequest }),
      ...(input.portableContextTransferReceipt === undefined
        ? {}
        : { contextTransferReceipt: input.portableContextTransferReceipt }),
      // Only a continuation that names the boundary the provider observed after a refusal goes
      // through the provider's native continuation; any other follow-up is an ordinary turn.
      ...(continuesFromObservedBoundary(context.currentState(), input.nativeContextBoundaryProof)
        ? { nativeContextBoundaryProof: input.nativeContextBoundaryProof }
        : {}),
      onRetainedAdmission: async (retainedAdmission) => {
        const committed = context.commitAndWait({
          kind: 'run.retained.admitted',
          runId: admission.runId,
          admission: retainedAdmission,
        })
        if (committed !== undefined) await committed
        // An intent or an environment precedes the dispatch, which the adapter bounds itself. The
        // provider run exists once its reference is recorded, so silence from here on is a stall.
        if (
          retainedAdmission.phase !== 'dispatched' &&
          retainedAdmission.phase !== 'interactive_started'
        )
          return
        providerActiveAt = performance.now()
        idle.arm()
      },
    }
    if (context.ledger.isDetached(admission.runId)) return
    if (startsFreshAfterFailure(context, input, admission.runId))
      await context.commitAndWait({
        kind: 'run.warning',
        runId: admission.runId,
        code: 'FRESH_SESSION_AFTER_FAILURE',
        message: freshSessionAfterFailureNotice(admission),
        provider: { eventId: `${admission.runId}:fresh-session`, providerSequence: 0 },
      })
    const outcome = await pumpWithIdleBound(
      coalesceReadyEvents(context.execution.streamTurn(runtimeInput)),
      streamIdleMs(context.execution),
      idle,
      async (runtimeEvent) => {
        if (context.ledger.isDetached(admission.runId)) return 'stop'
        const status = context.findRun(admission.runId).status
        const event = isRuntimeEventEnvelope(runtimeEvent) ? runtimeEvent.event : runtimeEvent
        if (context.isTerminal(status)) {
          if (!(awaitingFinal && continuesTerminal(status, event))) return 'stop'
          // A gap after a terminal status would record reconnection and reopen the proven run.
          if (
            isRuntimeEventEnvelope(runtimeEvent) &&
            (runtimeEvent.coversFrom ?? runtimeEvent.sequence) >
              context.findRun(admission.runId).lastProviderSequence + 1
          )
            return 'stop'
        }
        if (terminalSeen) return 'stop'
        providerActiveAt = performance.now()
        idle.arm()
        if (endsProviderRun(event)) idle.settle(resultIdleMs(context.execution))
        if (isRuntimeEventEnvelope(runtimeEvent)) {
          const result = await context.ingestRuntimeEvent(runtimeEvent)
          if (result.accepted && runtimeEvent.event.type === 'final') {
            terminalSeen = true
            await context.flush()
            return 'stop'
          }
          awaitingFinal ||= reachedTerminalByStatus(context, admission.runId, result, event)
          return 'continue'
        }
        eventSequence += 1
        const receivedAt = context.clock.now()
        const eventId = eventIdFor(admission.runId, runtimeEvent, eventSequence)
        const meta = providerMeta(eventId, eventSequence, runtimeEvent, receivedAt)
        const result = await context.ingestRuntimeEvent({
          runId: admission.runId,
          eventId,
          sequence: eventSequence,
          receivedAt,
          ...(meta.occurredAt === undefined ? {} : { occurredAt: meta.occurredAt }),
          event: runtimeEvent,
        })
        if (result.accepted && runtimeEvent.type === 'final') {
          terminalSeen = true
          await context.flush()
          return 'stop'
        }
        awaitingFinal ||= reachedTerminalByStatus(context, admission.runId, result, event)
        return 'continue'
      },
    )
    if (outcome === 'stalled') {
      await recoverStalledStream(context, input, admission, abort, awaitingFinal, providerActiveAt)
      return
    }
    if (context.ledger.isDetached(admission.runId)) return
    if (!terminalSeen && awaitingFinal && !abort.signal.aborted)
      await recoverPendingFinal(context, admission.runId)
    if (!terminalSeen) await finishWithoutTerminal(context, input, admission, abort)
  } catch (error) {
    if (context.ledger.isDetached(admission.runId)) return
    if (terminalSeen) throw error
    // The run is already terminal, so reconnection refuses it; read its final result once here.
    if (awaitingFinal && !abort.signal.aborted) await recoverPendingFinal(context, admission.runId)
    if (isNativeContinuationRefusal(error) && !abort.signal.aborted) {
      await finishRefusedContinuation(context, admission.runId, error)
      return
    }
    await finishAfterError(context, input, admission, abort, error)
  } finally {
    context.ledger.deleteAbort(admission.runId)
    context.ledger.clearExplicitlyCancelled(admission.runId)
    const finalRun = context.findRun(admission.runId)
    // Read beside the queue: a provider may take seconds to list, and the next turn must not wait.
    const listing =
      context.isTerminal(finalRun.status) && finalRun.status !== 'unknown'
        ? recordRunnerCommands(context, finalRun).catch(() => undefined)
        : undefined
    if (
      context.isTerminal(finalRun.status) &&
      (finalRun.status !== 'unknown' ||
        (finalRun.capabilities.controls.cancel && context.execution.cancelRun === undefined)) &&
      !context.currentState().missingHistory.some((range) => range.runId === finalRun.id)
    )
      await continueAfterRun(context, admission.runId)
    await listing
  }
}

/** The stream went silent while Braid still showed the run live; the provider decides what next. */
async function recoverStalledStream(
  context: ExecutionRunPort,
  input: import('./application-types.js').SendInput,
  admission: import('../domain/receipts.js').RunAdmissionReceipt,
  abort: AbortController,
  awaitingFinal: boolean,
  providerActiveAt: number | undefined,
): Promise<void> {
  const runId = admission.runId
  if (context.ledger.isDetached(runId)) return
  if (context.isTerminal(context.findRun(runId).status)) {
    if (awaitingFinal && !abort.signal.aborted) await recoverPendingFinal(context, runId)
    return
  }
  const replayable =
    admission.capabilities.streaming.replay &&
    admission.capabilities.events.cursor &&
    context.execution.reconnect !== undefined
  if (abort.signal.aborted || context.ledger.isExplicitlyCancelled(runId) || !replayable) {
    if (!replayable && !abort.signal.aborted && !context.ledger.isExplicitlyCancelled(runId)) {
      await commitRequiredRecovery(context, {
        kind: 'run.unknown',
        runId,
        detail: 'provider stream went silent and cannot be replayed',
      })
      return
    }
    await finishWithoutTerminal(context, input, admission, abort)
    return
  }
  await reconnectRun(context, {
    operationId: `${input.operationId}:reconnect`,
    runId,
    stallDetail: stallDetail(context.execution),
    ...(providerActiveAt === undefined ? {} : { silentSince: providerActiveAt }),
  })
}

function reachedTerminalByStatus(
  context: ExecutionRunPort,
  runId: string,
  result: { readonly accepted: boolean },
  event: BraidRuntimeEvent,
): boolean {
  return (
    result.accepted && event.type === 'status' && context.isTerminal(context.findRun(runId).status)
  )
}

async function finishWithoutTerminal(
  context: ExecutionRunPort,
  input: import('./application-types.js').SendInput,
  admission: import('../domain/receipts.js').RunAdmissionReceipt,
  abort: AbortController,
): Promise<void> {
  if (context.isTerminal(context.findRun(admission.runId).status)) return
  if (
    !abort.signal.aborted &&
    admission.capabilities.streaming.replay &&
    admission.capabilities.events.cursor &&
    context.execution.reconnect
  ) {
    await reconnectRun(context, {
      operationId: `${input.operationId}:reconnect`,
      runId: admission.runId,
    })
    return
  }
  if (abort.signal.aborted || context.ledger.isExplicitlyCancelled(admission.runId)) {
    const pendingCancel = context.ledger.controlForRun(admission.runId, 'cancel')
    if (pendingCancel) {
      const acknowledgement = await pendingCancel.acknowledgement
      if (acknowledgement.outcome === 'accepted' || acknowledgement.outcome === 'already-applied')
        return
      if (!context.isTerminal(context.findRun(admission.runId).status)) {
        await commitRequiredRecovery(context, {
          kind: 'run.unknown',
          runId: admission.runId,
          detail: acknowledgement.detail ?? 'Cancellation outcome is unknown',
        })
      }
      return
    }
    const status = context.ledger.getCancelStatus(admission.runId) ?? 'cancelled'
    await commitRequiredRecovery(context, {
      kind: 'run.finished',
      runId: admission.runId,
      status:
        abort.signal.aborted && !context.ledger.isExplicitlyCancelled(admission.runId)
          ? 'aborted'
          : status,
      finalText: '',
      usage: UNKNOWN_TURN_USAGE,
      error:
        abort.signal.reason instanceof Error ? abort.signal.reason.message : 'Cancelled by user',
    })
  } else {
    await commitRequiredRecovery(context, {
      kind: 'run.unknown',
      runId: admission.runId,
      detail: 'The normalized event stream ended without a terminal event',
    })
  }
}

async function finishAfterError(
  context: ExecutionRunPort,
  input: import('./application-types.js').SendInput,
  admission: import('../domain/receipts.js').RunAdmissionReceipt,
  abort: AbortController,
  error: unknown,
): Promise<void> {
  if (context.isTerminal(context.findRun(admission.runId).status)) return
  const failure = runtimeFailure(error, 'RUNTIME_EXECUTION_ERROR')
  if (
    !(error instanceof RunStartRefusedError) &&
    !abort.signal.aborted &&
    admission.capabilities.streaming.replay &&
    admission.capabilities.events.cursor &&
    context.execution.reconnect
  ) {
    await reconnectRun(context, {
      operationId: `${input.operationId}:reconnect`,
      runId: admission.runId,
      priorFailureDetail: `the run failed: ${failure.text}`,
    })
    return
  }
  if (abort.signal.aborted || context.ledger.isExplicitlyCancelled(admission.runId)) {
    const pendingCancel = context.ledger.controlForRun(admission.runId, 'cancel')
    if (pendingCancel) {
      const acknowledgement = await pendingCancel.acknowledgement
      if (acknowledgement.outcome === 'accepted' || acknowledgement.outcome === 'already-applied')
        return
      if (!context.isTerminal(context.findRun(admission.runId).status)) {
        await commitRequiredRecovery(context, {
          kind: 'run.unknown',
          runId: admission.runId,
          detail: acknowledgement.detail ?? 'Cancellation outcome is unknown',
        })
      }
      return
    }
    const status = context.ledger.getCancelStatus(admission.runId) ?? 'cancelled'
    await commitRequiredRecovery(context, {
      kind: 'run.finished',
      runId: admission.runId,
      status:
        abort.signal.aborted && !context.ledger.isExplicitlyCancelled(admission.runId)
          ? 'aborted'
          : status,
      finalText: '',
      usage: UNKNOWN_TURN_USAGE,
      error: failure.code,
      ...(failure.cause === undefined ? {} : { reason: failure.cause }),
    })
  } else {
    await commitRequiredRecovery(context, {
      kind: 'run.finished',
      runId: admission.runId,
      status: 'failed',
      finalText: '',
      usage: UNKNOWN_TURN_USAGE,
      error: failure.code,
      ...(failure.cause === undefined ? {} : { reason: failure.cause }),
    })
  }
}

/** This run opened a new native session because the run before it on the branch failed. */
function startsFreshAfterFailure(
  context: ExecutionRunPort,
  input: RunExecutionSnapshot,
  runId: string,
): boolean {
  if (input.sessionId !== undefined || input.nativeSessionId !== undefined) return false
  const state = context.currentState()
  return freshSessionAfterFailure({
    ...input,
    state: {
      ...state,
      runs: state.runs.filter((run) => run.id !== runId),
      messages: state.messages.filter((message) => message.runId !== runId),
    },
  })
}

/**
 * What follows a run that ended: the message its provider refused, sent once more, or the branch's
 * queue. The run of the message sent again empties the queue when it ends.
 */
export async function continueAfterRun(context: ExecutionRunPort, runId: string): Promise<void> {
  if (context.ledger.takeSendAgain(runId) && (await continueAfterOwnTurn(context, runId))) return
  await drainQueue(context)
}

export async function drainQueue(context: ExecutionRunPort & SendAccess): Promise<void> {
  const state = context.currentState()
  const next = state.queuedInputs.find((candidate) => {
    const completed = state.runs.find((run) => run.id === candidate.runId)
    if (!completed) return false
    const conversationId = candidate.conversationId ?? completed.conversationId
    const branchId = candidate.branchId ?? completed.branchId
    return activeRunForBranch(state, conversationId, branchId) === undefined
  })
  if (!next) return
  if (state.missingHistory.some((range) => range.runId === next.runId)) return
  const completed = context.findRun(next.runId)
  if (
    (completed.status === 'unknown' &&
      (!completed.capabilities.controls.cancel || context.execution.cancelRun !== undefined)) ||
    !context.isTerminal(completed.status)
  )
    return
  if (!context.ledger.claimQueueDrain(next.operationId)) return
  try {
    if (await sendQueued(context, next, completed)) return
  } finally {
    context.ledger.releaseQueueDrain(next.operationId)
  }
  await drainQueue(context)
}

/** Answers false for a message that starts no run, so the ones behind it still get their turn. */
async function sendQueued(
  context: ExecutionRunPort & SendAccess,
  next: QueuedInput,
  completed: BraidRun,
): Promise<boolean> {
  // The runner took it before its run ended, and only the journal does not say so yet.
  if (isDelivered(context, next)) {
    await settleDelivered(context, next)
    return false
  }
  const { text, attachments, masked } = queuedMessage(context, next)
  // A message the runner may already have must not start a second turn with the same words.
  const outcome = isUnconfirmed(context, next) ? await askDelivery(context, next) : 'never-arrived'
  if (outcome === 'delivered') {
    await settleDelivered(context, next)
    return false
  }
  if (masked || outcome === 'unknown') {
    await refuseQueuedInput(context, next)
    return false
  }
  const message = {
    operationId: next.operationId,
    text,
    ...(attachments === undefined ? {} : { attachments }),
    conversationId: next.conversationId ?? completed.conversationId,
    branchId: next.branchId ?? completed.branchId,
  }
  // After a refused continuation the branch continues only from the observed boundary, and after
  // a failed run only from the boundary the provider proves for it.
  const selected = selectedConfiguration(context, message)
  const source = nativeContinuationSource({
    state: context.currentState(),
    ...message,
    ...selected,
  })
  const receipt =
    source === undefined || (source.proof === undefined && source.run.status === 'completed')
      ? context.send(message)
      : await continueNative(context, { ...selected, ...message })
  try {
    await receipt.admissionReady
  } catch (error) {
    if (error instanceof AppError && error.code === QUEUED_NOT_SENT) return false
    throw error
  }
  const removed = context.commitAndWait({
    kind: 'run.queue.removed',
    runId: next.runId,
    operationId: next.operationId,
  })
  if (removed !== undefined) await removed
  return true
}
