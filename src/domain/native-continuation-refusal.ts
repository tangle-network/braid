import type { NativeContextBoundaryProof } from '@tangle-network/agent-interface'

/** The provider's answer when it refused to continue a conversation's native session. */
export type NativeContinuationRefusalStatus =
  | 'boundary_mismatch'
  | 'conflict'
  | 'unknown_session'
  | 'unverified'
  | 'transport_failure'

/**
 * What the next message on the branch does after a refused native continuation.
 *
 * - `continue-from-actual`: the runner moved its own session on outside Braid; the provider
 *   observed where it now stands and admits a continuation that names that point.
 * - `fresh-session`: the session cannot be continued as Braid left it; the next message starts a
 *   new native session on the same branch.
 * - `send-again`: the provider holds another request under the refused operation.
 * - `start-over`: the provider said sending the message again is not safe, since it may have
 *   started; only a new conversation continues.
 */
export type NativeContinuationNextStep =
  | 'continue-from-actual'
  | 'fresh-session'
  | 'send-again'
  | 'start-over'

/**
 * Kept on the refused run's terminal event, so the journal records where the runner's session
 * was expected and where the provider observed it, and the next message acts on that record
 * after a restart too.
 */
export interface NativeContinuationRefusalRecord {
  readonly status?: NativeContinuationRefusalStatus
  readonly expectedBoundary?: NativeContextBoundaryProof
  readonly actualBoundary?: NativeContextBoundaryProof
  readonly next: NativeContinuationNextStep
}

/** The provider observed the same native session at another point: the runner moved it on. */
export function movedOnInSameSession(
  expected: NativeContextBoundaryProof | undefined,
  actual: NativeContextBoundaryProof | undefined,
  digest: (value: unknown) => string,
): boolean {
  if (expected === undefined || actual === undefined) return false
  return (
    actual.runId === expected.runId &&
    actual.provider === expected.provider &&
    actual.environmentId === expected.environmentId &&
    actual.sessionId === expected.sessionId &&
    actual.executionId === expected.executionId &&
    actual.requestDigest === expected.requestDigest &&
    digest(actual.boundary) !== digest(expected.boundary)
  )
}

/**
 * The next step for a refusal. Continuing from the observed point needs the provider to say it
 * admits a continuation that names it; without that, the same native session cannot be
 * continued and the next message starts a fresh one.
 */
export function nativeContinuationNextStep(input: {
  readonly status?: NativeContinuationRefusalStatus
  readonly movedOn: boolean
  readonly continuesFromObservedBoundary: boolean
}): NativeContinuationNextStep {
  if (input.status === 'conflict') return 'send-again'
  if (input.status === 'transport_failure') return 'start-over'
  if (input.status === 'boundary_mismatch' && input.movedOn && input.continuesFromObservedBoundary)
    return 'continue-from-actual'
  return 'fresh-session'
}
