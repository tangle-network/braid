import { harnessDisplayName } from '@tangle-network/agent-interface/harness'
import { canonicalDigest } from '../domain/canonical.js'
import type { RunAdmissionReceipt } from '../domain/receipts.js'
import type { NativeContinuationRefusedError } from '../ports/execution.js'

const NEW_CONVERSATION = 'Start a new conversation with /new to continue.'

/**
 * What a person reads when the provider refused to continue this conversation's native session.
 * Each answer says what happened, that nothing ran, and what to do next; the runner is named when
 * the run's receipt names it.
 */
export function refusedContinuationReason(
  refusal: NativeContinuationRefusedError,
  receipt: RunAdmissionReceipt | undefined,
): string {
  const runner = receipt?.requested.runner ?? receipt?.requested.profile.harness
  const agent = runner === undefined ? 'The runner' : harnessDisplayName(runner)
  switch (refusal.status) {
    case 'boundary_mismatch':
      return sameSessionMovedOn(refusal)
        ? `${agent} kept working on its own after its last reply, outside Braid, so its session moved past this conversation and the provider refused this message. Nothing ran. ${NEW_CONVERSATION}`
        : `${agent}'s session is no longer where this conversation left it, so the provider refused this message. Nothing ran. ${NEW_CONVERSATION}`
    case 'unknown_session':
      return `The provider no longer has ${agent}'s session for this conversation, so it refused this message. Nothing ran. ${NEW_CONVERSATION}`
    case 'unverified':
      return `The provider could not confirm where ${agent}'s session stands, so it refused to continue it. Nothing ran. ${NEW_CONVERSATION}`
    case 'conflict':
      return 'The provider already holds a different request under this message, so it refused it. Nothing ran. Send the message again.'
    case 'transport_failure':
      return `The provider could not start this message and said sending it again is not safe. ${NEW_CONVERSATION}`
    case undefined:
      return `The provider refused to continue ${agent}'s session and did not say why. Nothing ran. ${NEW_CONVERSATION}`
  }
}

/**
 * The boundary the provider observed is in the session Braid continued, at another point: the
 * runner's own work moved it. Without both boundaries the status alone says the same.
 */
function sameSessionMovedOn(refusal: NativeContinuationRefusedError): boolean {
  const actual = refusal.actualBoundary
  const expected = refusal.expectedBoundary
  if (actual === undefined || expected === undefined) return true
  return (
    actual.provider === expected.provider &&
    actual.environmentId === expected.environmentId &&
    actual.sessionId === expected.sessionId &&
    canonicalDigest(actual.boundary) !== canonicalDigest(expected.boundary)
  )
}
