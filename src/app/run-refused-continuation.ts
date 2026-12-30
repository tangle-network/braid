import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import { canonicalDigest } from '../domain/canonical.js'
import { type RecoveredMessage, recoveredMessage } from '../domain/recovered-message.js'
import { UNKNOWN_TURN_USAGE } from '../domain/run-usage.js'
import type { BraidRun } from '../domain/state.js'
import type { NativeContinuationRefusedError } from '../ports/execution.js'
import type {
  ExecutionRunPort,
  LedgerAccess,
  ReplayPort,
  StateReader,
} from './application-ports.js'
import { effectiveRunConfiguration } from './effective-run-configuration.js'
import {
  nativeContinuationRefusalRecord,
  refusedContinuationReason,
} from './native-continuation-refusal.js'
import { runtimeFailure } from './provider-values.js'
import { continueNative } from './run-admission-continuation.js'
import { commitRequiredRecovery } from './run-required-commit.js'

/** Marks the one send Braid makes itself, so its refusal is never sent again. */
const OWN_TURN_SEND = 'operation-own-turn-'

/**
 * The provider refused the continuation and keeps that answer for the operation, so reconnecting
 * would send the same refused operation again. The run ends failed with the plain reason, and the
 * ledger says when Braid sends the message once more as a new operation: only when the runner
 * moved its own session on, so the session and its memory continue, and the person still has the
 * same agent selected. The refusal can answer the message itself or, after its reply was lost,
 * the recovery that asked again; the message has not run either way.
 */
export async function finishRefusedContinuation(
  context: ReplayPort,
  runId: string,
  refusal: NativeContinuationRefusedError,
): Promise<void> {
  const run = context.findRun(runId)
  if (context.isTerminal(run.status)) return
  const record = nativeContinuationRefusalRecord(refusal)
  const selected = selectedConfiguration(context, { ...run, mode: run.receipt.requested.mode })
  const sendAgain =
    record.next === 'continue-from-actual' &&
    !run.operationId.startsWith(OWN_TURN_SEND) &&
    !messageOf(context, run).masked &&
    !context.ledger.isDetached(runId) &&
    isLastOnBranch(context, run) &&
    context.ledger.controlForRun(runId, 'cancel') === undefined &&
    !context.ledger.isExplicitlyCancelled(runId) &&
    selected.connectionId === run.receipt.requested.connectionId &&
    canonicalAgentProfileDigestHex(selected.profile) === run.receipt.profileDigest
  await commitRequiredRecovery(context, {
    kind: 'run.finished',
    runId,
    status: 'failed',
    finalText: '',
    usage: UNKNOWN_TURN_USAGE,
    error: refusal.code,
    reason: refusedContinuationReason(refusal, record, run.receipt, sendAgain),
    nativeContinuationRefusal: record,
  })
  if (sendAgain) context.ledger.markSendAgain(runId)
}

/** The run's message as this process sent it, or the masked copy a restart leaves. */
function messageOf(context: LedgerAccess, run: BraidRun): RecoveredMessage {
  return recoveredMessage(run.receipt.requested, context.ledger.operationForRun(run.id)?.request)
}

/** A message sent after later ones ran would land behind them, so Braid never sends it then. */
export function isLastOnBranch(context: StateReader, run: BraidRun): boolean {
  const branch = context
    .currentState()
    .runs.filter(
      (candidate) =>
        candidate.conversationId === run.conversationId && candidate.branchId === run.branchId,
    )
  return branch.at(-1)?.id === run.id
}

/**
 * Sends the refused message from the boundary the provider observed. Only the process that
 * recorded the refusal calls this, so a run that had already ended is never sent again. When the
 * send fails, the refused run says so, because its line already announced it.
 */
export async function continueAfterOwnTurn(
  context: ExecutionRunPort,
  refusedRunId: string,
): Promise<boolean> {
  const refused = context.findRun(refusedRunId)
  const { text, attachments } = messageOf(context, refused)
  const { mode } = refused.receipt.requested
  const { conversationId, branchId } = refused
  const operationId = `${OWN_TURN_SEND}${canonicalDigest(refused.operationId).slice(0, 40)}`
  try {
    const receipt = await continueNative(context, {
      ...selectedConfiguration(context, { conversationId, branchId, mode }),
      operationId,
      text,
      ...(attachments === undefined ? {} : { attachments }),
      ...(mode === undefined ? {} : { mode }),
      conversationId,
      branchId,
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
export function selectedConfiguration(
  context: StateReader,
  input: {
    readonly conversationId?: string
    readonly branchId?: string
    readonly mode?: string | undefined
  },
) {
  const { conversationId, branchId, mode } = input
  return effectiveRunConfiguration(context.currentState(), context.profile(), {
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(branchId === undefined ? {} : { branchId }),
    ...(mode === undefined ? {} : { mode }),
  })
}
