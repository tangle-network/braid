import { canonicalDigest } from '../domain/canonical.js'
import type { OperationFingerprintPort } from './operation-fingerprint.js'

/** Distinguishes two stop reasons that look the same in the masked journal. */
export function cancelReasonFingerprint(
  host: OperationFingerprintPort,
  operationId: string,
  reason: string,
): string {
  return host.fingerprint({ effectKind: 'run.control.cancel', request: { operationId, reason } })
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
