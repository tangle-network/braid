import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import { canonicalDigest } from '../domain/canonical.js'
import { UNKNOWN_TURN_USAGE } from '../domain/run-usage.js'
import { type BraidRuntimeEvent, isRuntimeEventEnvelope } from '../domain/runtime-events.js'
import { activeRunForBranch } from '../domain/state.js'
import {
  type ExecuteTurnInput,
  isNativeContinuationRefusal,
  type NativeContinuationRefusedError,
  RunStartRefusedError,
} from '../ports/execution.js'
import type { ExecutionRunPort, SendAccess } from './application-ports.js'
import { effectiveRunConfiguration } from './effective-run-configuration.js'
import {
  freshSessionAfterFailureNotice,
  nativeContinuationRefusalRecord,
  refusedContinuationReason,
} from './native-continuation-refusal.js'
import { runtimeFailure } from './provider-values.js'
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
import { reconnectRun } from './run-replay.js'
import { recordRunnerCommands } from './run-runner-commands.js'
import {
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
  // Set when Braid sends a refused message once more itself, ahead of the queue.
  let sendAgain = false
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
        // The provider run exists now, so silence from here on is a stall.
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
      sendAgain = await finishRefusedContinuation(context, input, admission, error)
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
    if (sendAgain && (await continueAfterOwnTurn(context, input, admission.runId))) {
      // The run of the message sent again drains the queue when it ends.
    } else if (
      context.isTerminal(finalRun.status) &&
      (finalRun.status !== 'unknown' ||
        (finalRun.capabilities.controls.cancel && context.execution.cancelRun === undefined)) &&
      !context.currentState().missingHistory.some((range) => range.runId === finalRun.id)
    )
      await drainQueue(context)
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

/** Marks the one send Braid makes itself, so its refusal is never sent again. */
const OWN_TURN_SEND = 'operation-own-turn-'

/**
 * The provider refused the continuation and keeps that answer for the operation, so reconnecting
 * would send the same refused operation again. The run ends failed with the plain reason.
 * Returns whether Braid sends the message once more as a new operation: only when the runner
 * moved its own session on, so the session and its memory continue, and the person still has the
 * same agent selected.
 */
async function finishRefusedContinuation(
  context: ExecutionRunPort,
  input: RunExecutionSnapshot,
  admission: import('../domain/receipts.js').RunAdmissionReceipt,
  refusal: NativeContinuationRefusedError,
): Promise<boolean> {
  const { runId } = admission
  if (context.isTerminal(context.findRun(runId).status)) return false
  const record = nativeContinuationRefusalRecord(refusal)
  const selected = selectedConfiguration(context, input)
  const sendAgain =
    record.next === 'continue-from-actual' &&
    !input.operationId.startsWith(OWN_TURN_SEND) &&
    context.ledger.controlForRun(runId, 'cancel') === undefined &&
    !context.ledger.isExplicitlyCancelled(runId) &&
    selected.connectionId === input.connectionId &&
    canonicalAgentProfileDigestHex(selected.profile) === admission.profileDigest
  await commitRequiredRecovery(context, {
    kind: 'run.finished',
    runId,
    status: 'failed',
    finalText: '',
    usage: UNKNOWN_TURN_USAGE,
    error: refusal.code,
    reason: refusedContinuationReason(refusal, record, admission, sendAgain),
    nativeContinuationRefusal: record,
  })
  return sendAgain
}

/**
 * Sends the refused message from the boundary the provider observed. Only the live execution of
 * the refused run calls this, so restart and replay never do. When the send fails, the refused
 * run says so, because its line already announced it.
 */
async function continueAfterOwnTurn(
  context: ExecutionRunPort,
  input: RunExecutionSnapshot,
  refusedRunId: string,
): Promise<boolean> {
  const operationId = `${OWN_TURN_SEND}${canonicalDigest(input.operationId).slice(0, 40)}`
  try {
    const receipt = await continueNative(context, {
      ...selectedConfiguration(context, input),
      operationId,
      text: input.text,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      conversationId: input.conversationId,
      branchId: input.branchId,
    })
    if (receipt.admissionReady !== undefined) await receipt.admissionReady
    return true
  } catch (error) {
    if (context.currentState().runs.some((run) => run.operationId === operationId)) return true
    const committed = context.commitAndWait({
      kind: 'run.warning',
      runId: refusedRunId,
      code: 'NOT_SENT_AGAIN',
      message: `Braid could not send this message again, so it has not run. Send it again yourself. ${runtimeFailure(error, 'RUNTIME_EXECUTION_ERROR').text}`,
      provider: {
        eventId: `${refusedRunId}:not-sent-again`,
        providerSequence: context.findRun(refusedRunId).lastProviderSequence,
      },
    })
    if (committed !== undefined) await committed
    return false
  }
}

/** The profile and connection a send on the run's branch would use now. */
function selectedConfiguration(
  context: ExecutionRunPort,
  input: Pick<RunExecutionSnapshot, 'conversationId' | 'branchId' | 'mode'>,
) {
  const { conversationId, branchId, mode } = input
  return effectiveRunConfiguration(context.currentState(), context.profile(), {
    conversationId,
    branchId,
    ...(mode === undefined ? {} : { mode }),
  })
}

async function commitRequiredRecovery(
  context: ExecutionRunPort,
  event: import('../domain/events.js').BraidEvent,
): Promise<void> {
  let durableEvent = event
  if (event.kind === 'run.finished' && event.finalText.length === 0) {
    const pending = finishPendingText(context, event.runId)
    if (pending.length > 0) durableEvent = { ...event, finalText: pending, finalTextMode: 'append' }
  } else if (event.kind === 'run.unknown') {
    const pending = finishPendingText(context, event.runId)
    if (pending.length > 0) durableEvent = { ...event, pendingText: pending }
  }
  const commit = context.commitAndWaitRecovery ?? context.commitAndWait
  const result = commit(durableEvent)
  if (result !== undefined) await result
  if (event.kind === 'run.finished' || event.kind === 'run.unknown')
    context.streamSanitizer.reset(event.runId)
}

function finishPendingText(context: ExecutionRunPort, runId: string): string {
  const pending = context.streamSanitizer.finish(runId, 'text')
  return pending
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
    const message = {
      operationId: next.operationId,
      text: next.text,
      ...(next.attachments === undefined ? {} : { attachments: next.attachments }),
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
    if (receipt.admissionReady !== undefined) await receipt.admissionReady
    const removed = context.commitAndWait({
      kind: 'run.queue.removed',
      runId: next.runId,
      operationId: next.operationId,
    })
    if (removed !== undefined) await removed
  } finally {
    context.ledger.releaseQueueDrain(next.operationId)
  }
}
