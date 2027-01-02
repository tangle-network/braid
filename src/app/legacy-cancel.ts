import { redactSensitiveText } from '../domain/redaction.js'
import type { BraidState } from '../domain/state.js'
import { operationId } from './application-guards.js'
import type { CancelInput, CancelReceipt } from './application-options.js'
import type { ControlReceipt } from './application-types.js'
import { AppError } from './errors.js'
import {
  cancelReasonFingerprint,
  cancelRequestDigest,
  DEFAULT_CANCEL_REASON,
} from './operation-ledger.js'
import type { OperationFingerprintPort } from './operation-fingerprint.js'
import type { RunLedger } from './run-ledger.js'
import { isStoppableRun } from './run-status.js'

export interface LegacyCancelHost extends OperationFingerprintPort {
  readonly state: () => BraidState
  readonly snapshot: () => BraidState
  readonly ledger: Pick<RunLedger, 'getControl'>
  readonly cancelRun: (input: {
    readonly operationId: string
    readonly runId: string
    readonly reason: string
    readonly terminalStatus: 'aborted'
    readonly legacy: true
  }) => Promise<ControlReceipt>
}

/** Compatibility surface for callers that expect a synchronous cancel receipt. */
export function legacyCancel(host: LegacyCancelHost, input: CancelInput): CancelReceipt {
  const opId = operationId(input.operationId, 'cancel')
  const state = host.state()
  const previous = host.ledger.getControl(opId)
  const runId = input.runId ?? previous?.runId ?? state.activeRunId
  if (!runId) throw new AppError('UNKNOWN_RUN', 'There is no run to cancel')
  const run = state.runs.find((candidate) => candidate.id === runId)
  const exactReason = input.reason ?? DEFAULT_CANCEL_REASON
  const reason = redactSensitiveText(exactReason)
  const providerSessionId =
    previous === undefined ? run?.providerSessionId : previous.providerSessionId
  const digest = cancelRequestDigest(runId, reason, providerSessionId)

  if (previous) {
    if (
      (previous.digest !== digest &&
        previous.digest !== cancelRequestDigest(runId, exactReason, providerSessionId)) ||
      (previous.reasonFingerprint !== undefined &&
        previous.reasonFingerprint !== cancelReasonFingerprint(host, opId, exactReason))
    ) {
      throw new AppError(
        'OPERATION_CONFLICT',
        `Operation ${opId} was already used with different input`,
      )
    }
    return {
      operationId: opId,
      runId,
      revision: state.revision,
      replayed: true,
      ...(previous.replayNotice === undefined ? {} : { notice: previous.replayNotice }),
      completion: previous.completion.then(host.snapshot),
    }
  }

  if (!run || !isStoppableRun(run)) {
    throw new AppError('UNKNOWN_RUN', `Run ${runId} is not active`)
  }
  const completion = host
    .cancelRun({
      operationId: opId,
      runId,
      reason: exactReason,
      terminalStatus: 'aborted',
      legacy: true,
    })
    .then((receipt) => receipt.completion)
    .then(host.snapshot)
  return {
    operationId: opId,
    runId,
    revision: state.revision,
    replayed: false,
    completion,
  }
}
