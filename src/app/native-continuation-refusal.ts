import { harnessDisplayName } from '@tangle-network/agent-interface/harness'
import { canonicalDigest } from '../domain/canonical.js'
import {
  movedOnInSameSession,
  type NativeContinuationRefusalRecord,
  nativeContinuationNextStep,
} from '../domain/native-continuation-refusal.js'
import type { RunAdmissionReceipt } from '../domain/receipts.js'
import type { NativeContinuationRefusedError } from '../ports/execution.js'

/** The durable record of a refusal: what the provider said and what the next message does. */
export function nativeContinuationRefusalRecord(
  refusal: NativeContinuationRefusedError,
): NativeContinuationRefusalRecord {
  return {
    ...(refusal.status === undefined ? {} : { status: refusal.status }),
    ...(refusal.expectedBoundary === undefined
      ? {}
      : { expectedBoundary: refusal.expectedBoundary }),
    ...(refusal.actualBoundary === undefined ? {} : { actualBoundary: refusal.actualBoundary }),
    next: nativeContinuationNextStep({
      ...(refusal.status === undefined ? {} : { status: refusal.status }),
      movedOn: movedOnInSameSession(
        refusal.expectedBoundary,
        refusal.actualBoundary,
        canonicalDigest,
      ),
      continuesFromObservedBoundary: refusal.continuesFromObservedBoundary,
    }),
  }
}

/**
 * The one line a person reads when the provider refused to continue this conversation's native
 * session: what happened, that the message did not run, and what sending it again does. The
 * runner is named when the run's receipt names it.
 */
export function refusedContinuationReason(
  refusal: NativeContinuationRefusedError,
  record: NativeContinuationRefusalRecord,
  receipt: RunAdmissionReceipt | undefined,
  braidSendsAgain = false,
): string {
  const agent = agentName(receipt)
  if (record.next === 'send-again')
    return 'The provider already holds a different request under this message, so it refused it. Nothing ran. Send the message again.'
  const next = braidSendsAgain
    ? `Braid is sending it again to continue from where ${agent} is now.`
    : whatNext(record, agent)
  return `${whatHappened(refusal, agent)} ${next}`
}

/** The one line of a message that starts a fresh native session because the turn before it failed. */
export function freshSessionAfterFailureNotice(receipt: RunAdmissionReceipt): string {
  const agent = agentName(receipt)
  return `The last turn failed and the provider could not confirm where ${agent}'s session stands, so this message runs in a new ${agent} session, which starts without this conversation's earlier turns.`
}

function agentName(receipt: RunAdmissionReceipt | undefined): string {
  const runner = receipt?.requested.runner ?? receipt?.requested.profile.harness
  return runner === undefined ? 'The runner' : harnessDisplayName(runner)
}

function whatHappened(refusal: NativeContinuationRefusedError, agent: string): string {
  switch (refusal.status) {
    case 'boundary_mismatch':
      return statusSaysMovedOn(refusal)
        ? `${agent} ran a turn on its own outside Braid after its last reply, so this message did not run.`
        : `${agent}'s session is no longer where this conversation left it, so this message did not run.`
    case 'unknown_session':
      return `The provider no longer has ${agent}'s session for this conversation, so this message did not run.`
    case 'unverified':
      return `The provider could not confirm where ${agent}'s session stands, so this message did not run.`
    case 'conflict':
      return 'The provider already holds a different request under this message, so this message did not run.'
    case 'transport_failure':
      return 'The provider could not start this message and said sending it again is not safe.'
    case undefined:
      return `The provider refused to continue ${agent}'s session and did not say why, so this message did not run.`
  }
}

function whatNext(record: NativeContinuationRefusalRecord, agent: string): string {
  switch (record.next) {
    case 'continue-from-actual':
      return `Send it again to continue from where ${agent} is now.`
    case 'fresh-session':
      return `Send it again to continue in a new ${agent} session, which starts without this conversation's earlier turns, or start over with /new.`
    case 'send-again':
      return 'Send the message again.'
    case 'start-over':
      return 'Start a new conversation with /new to continue.'
  }
}

/**
 * The runner's own work moved the session: the provider observed the session Braid continued at
 * another point. Without both boundaries the status alone says the same.
 */
function statusSaysMovedOn(refusal: NativeContinuationRefusedError): boolean {
  if (refusal.actualBoundary === undefined || refusal.expectedBoundary === undefined) return true
  return movedOnInSameSession(refusal.expectedBoundary, refusal.actualBoundary, canonicalDigest)
}
