import { canonicalDigest } from '../domain/canonical.js'
import type { ControlAcknowledgement } from '../ports/execution.js'
import type { OperationFingerprintPort } from './operation-fingerprint.js'

/** Distinguishes two stop reasons that look the same in the masked journal. */
export function cancelReasonFingerprint(
  host: OperationFingerprintPort,
  operationId: string,
  reason: string,
): string {
  return host.fingerprint({ effectKind: 'run.control.cancel', request: { operationId, reason } })
}

export function keylessCancelReplayNotice(outcome: ControlAcknowledgement['outcome']): string {
  const previous =
    outcome === 'accepted' || outcome === 'already-applied'
      ? 'Already cancelled.'
      : outcome === 'rejected'
        ? 'The cancellation was rejected.'
        : 'The cancellation outcome is unknown.'
  return `${previous} The reason can't be compared on this storage.`
}

export const DEFAULT_CANCEL_REASON = 'Cancelled by user'

export function cancelRequestDigest(
  runId: string,
  reason: string,
  providerSessionId?: string,
): string {
  return canonicalDigest({
    control: 'cancel',
    runId,
    providerSessionId: providerSessionId ?? null,
    reason,
    text: null,
    cursor: null,
  })
}

export function shutdownRequestDigest(): string {
  return canonicalDigest({ command: 'shutdown' })
}
