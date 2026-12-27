import type { AgentProfile, NativeContextBoundaryProof } from '@tangle-network/agent-interface'
import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import { canonicalDigest } from '../domain/canonical.js'
import { UNKNOWN_OUTCOME_STEP } from '../domain/provider-values.js'
import { type BraidState, isRecoverableRun } from '../domain/state.js'
import { type ExecuteTurnInput, runSupportsNativeContinuation } from '../ports/execution.js'

export interface ContinuationInput {
  readonly state: BraidState
  readonly conversationId: string
  readonly branchId: string
  readonly profile: Readonly<AgentProfile>
  readonly connectionId?: string
}

/** Return the fully observed branch tip eligible for a follow-up on this route. */
function continuationRunFor(input: ContinuationInput): BraidState['runs'][number] | undefined {
  const previous = input.state.runs
    .filter((run) => run.conversationId === input.conversationId && run.branchId === input.branchId)
    .at(-1)
  if (previous === undefined || !previous.complete) return undefined
  if (previous.status !== 'completed' && previous.status !== 'failed') {
    // A stop before dispatch can have a proposed session ID even though no session was opened.
    if (
      (previous.status !== 'cancelled' && previous.status !== 'aborted') ||
      previous.controlRef === undefined ||
      previous.controlRef.sessionId !== previous.providerSessionId
    )
      return undefined
  }

  const tip = input.state.messages
    .filter(
      (message) =>
        message.conversationId === input.conversationId && message.branchId === input.branchId,
    )
    .at(-1)
  if (tip === undefined || tip.runId !== previous.id || !tip.complete) return undefined

  const previousConnection =
    previous.connectionId ?? previous.receipt.requested.connectionId ?? undefined
  if (previousConnection !== input.connectionId) return undefined

  const currentProfileDigest = canonicalAgentProfileDigestHex(input.profile)
  if (previous.receipt.profileDigest !== currentProfileDigest) return undefined
  return previous
}

/**
 * Return the only provider session that is safe for an ordinary follow-up.
 * A session is reusable only at the current branch tip and with the exact
 * recorded profile and connection. After a failure or stop, the provider must have advertised
 * session continuation. Routes requiring a boundary proof continue through the native path.
 */
export function continuationSessionFor(input: ContinuationInput): string | undefined {
  const previous = continuationRunFor(input)
  if (
    previous === undefined ||
    previous.providerSessionId === undefined ||
    !previous.capabilities.sessions.continue ||
    (previous.status !== 'completed' &&
      (previous.capabilities.environment?.sessions.continue !== true ||
        runSupportsNativeContinuation(previous.capabilities)))
  )
    return undefined
  return previous.providerSessionId
}

/**
 * The provider document the latest run of a provider session recorded. The execution port reads
 * it to keep that session on the route it began on.
 */
export function sessionEnvironmentInput(
  state: Pick<BraidState, 'runs'>,
  sessionId: string | undefined,
): Pick<ExecuteTurnInput, 'sessionEnvironment'> {
  if (sessionId === undefined) return {}
  const run = state.runs.findLast((candidate) => candidate.providerSessionId === sessionId)
  const environment = run?.capabilities.environment
  return environment === undefined ? {} : { sessionEnvironment: environment }
}

/**
 * The runner's own session a turn's provider session resumes. A turn that continues a provider
 * session repeats what that session's first run asked for, because the value is part of how the
 * session was created. A turn that starts one takes the branch's native session until a run on
 * the branch has completed; after that a new session carries Braid's own history instead.
 */
export function nativeSessionInput(
  state: Pick<BraidState, 'runs' | 'branches'>,
  target: { readonly conversationId?: string; readonly branchId?: string },
  sessionId: string | undefined,
): Pick<ExecuteTurnInput, 'nativeSessionId'> {
  if (sessionId !== undefined) {
    const first = state.runs.find((run) => run.providerSessionId === sessionId)
    const requested = first?.receipt.requested.nativeSessionId
    return requested === undefined ? {} : { nativeSessionId: requested }
  }
  const branch = state.branches.find(
    (candidate) =>
      candidate.id === target.branchId && candidate.conversationId === target.conversationId,
  )
  if (branch?.nativeSessionId === undefined) return {}
  const answered = state.runs.some(
    (run) =>
      run.conversationId === target.conversationId &&
      run.branchId === target.branchId &&
      run.status === 'completed',
  )
  return answered ? {} : { nativeSessionId: branch.nativeSessionId }
}

/**
 * Return the only run eligible for an exact native continuation. A failed run is eligible as a
 * completed one is, because the provider's boundary proof names that exact run; a run whose own
 * continuation was refused never reached the session, so its recorded refusal decides instead.
 */
export function resolveNativeContinuationRun(
  input: ContinuationInput,
): BraidState['runs'][number] | undefined {
  const previous = continuationRunFor(input)
  if (
    previous === undefined ||
    previous.nativeContinuationRefusal !== undefined ||
    previous.providerSessionId === undefined ||
    previous.controlRef === undefined ||
    !runSupportsNativeContinuation(previous.capabilities)
  )
    return undefined
  return previous
}

export function branchHasVisibleHistory(input: {
  readonly state: BraidState
  readonly conversationId: string
  readonly branchId: string
}): boolean {
  return input.state.messages.some(
    (message) =>
      message.conversationId === input.conversationId && message.branchId === input.branchId,
  )
}

/**
 * Admission refuses a send when the connection cannot carry branch history into a new provider
 * session and the send does not continue an existing one. The send capability uses the same rule.
 */
export function branchHistoryBlocked(
  input: ContinuationInput & {
    readonly portableContext: unknown
    readonly continuesSession: boolean
  },
): boolean {
  return (
    input.portableContext === 'unavailable' &&
    !input.continuesSession &&
    branchHasVisibleHistory(input) &&
    !freshSessionAfterRefusal(input) &&
    !freshSessionAfterFailure(input)
  )
}

/**
 * The branch's latest run failed on a route that continues only from a proven boundary. When the
 * provider proves none for that run, the next message starts a fresh native session on the branch,
 * and its run says that the session starts without the earlier turns.
 */
export function freshSessionAfterFailure(input: ContinuationInput): boolean {
  const previous = continuationRunFor(input)
  return (
    previous?.status === 'failed' &&
    previous.nativeContinuationRefusal === undefined &&
    runSupportsNativeContinuation(previous.capabilities)
  )
}

/**
 * The portable-context answer this connection gave for the same runner and model in its latest
 * admission receipt. One connection can serve several agents (a CLI Bridge serves Claude Code and
 * Codex), and each decides for itself whether it imports history, so another route's answer says
 * nothing about this one. With no receipt for this route, admission decides from its own receipt.
 */
export function reportedPortableContext(
  state: BraidState,
  connectionId: string | undefined,
  route: { readonly runner?: string; readonly model?: string } = {},
): unknown {
  if (connectionId === undefined) return undefined
  const run = state.runs.findLast((candidate) => {
    const receipt = candidate.receipt.materializationReceipt
    return (
      (candidate.connectionId ?? candidate.receipt.requested.connectionId) === connectionId &&
      receipt !== undefined &&
      (receipt.runner === undefined || receipt.runner === route.runner) &&
      (receipt.model === undefined || receipt.model === route.model)
    )
  })
  return run?.receipt.materializationReceipt?.portableContext
}

const ENDED_WITHOUT_COMPLETION: Readonly<Partial<Record<string, string>>> = {
  failed: 'failed',
  cancelled: 'was cancelled',
  aborted: 'was stopped',
  expired: 'expired',
  unknown: 'ended without a confirmed result',
}

/** Plain refusal text shared by the send capability and admission. */
export function branchHistoryRefusal(
  state: BraidState,
  conversationId: string,
  branchId: string,
): string {
  const tip = state.runs
    .filter((run) => run.conversationId === conversationId && run.branchId === branchId)
    .at(-1)
  if (tip?.status === 'unknown' && isRecoverableRun(tip) && tip.capabilities.controls.status)
    return `The last run on this branch ended without a confirmed result. ${UNKNOWN_OUTCOME_STEP}`
  const ended = tip === undefined ? undefined : ENDED_WITHOUT_COMPLETION[tip.status]
  const cause =
    ended === undefined
      ? "This connection can't carry this branch's history into a new session"
      : `The last run on this branch ${ended}, and this connection continues a branch only after a completed run`
  return `${cause}. Start a new conversation with /new to keep working on this connection.`
}

/**
 * The branch's latest run ended because the provider refused to continue its native session,
 * and the last run before it that ran in that session is the one the refusal concerns. The source must
 * still match the selected profile and connection, as any continuation does.
 */
function refusedContinuation(input: ContinuationInput):
  | {
      readonly record: NonNullable<BraidState['runs'][number]['nativeContinuationRefusal']>
      readonly source: BraidState['runs'][number]
    }
  | undefined {
  const onBranch = input.state.runs.filter(
    (run) => run.conversationId === input.conversationId && run.branchId === input.branchId,
  )
  const tip = onBranch.at(-1)
  const record = tip?.nativeContinuationRefusal
  if (tip === undefined || tip.status !== 'failed' || record === undefined) return undefined
  const source = onBranch.findLast(
    (run) =>
      run.complete &&
      (run.status === 'completed' ||
        run.status === 'cancelled' ||
        run.status === 'aborted' ||
        (run.status === 'failed' && run.nativeContinuationRefusal === undefined)),
  )
  if (source === undefined || source.providerSessionId === undefined) return undefined
  const sourceConnection = source.connectionId ?? source.receipt.requested.connectionId ?? undefined
  if (sourceConnection !== input.connectionId) return undefined
  if (source.receipt.profileDigest !== canonicalAgentProfileDigestHex(input.profile))
    return undefined
  return { record, source }
}

/**
 * After the runner moved its own session on outside Braid, the next message continues that
 * session from the boundary the provider observed, when the provider said it admits that. The
 * observed boundary must belong to the exact run Braid continued.
 */
function resolveObservedBoundaryContinuation(
  input: ContinuationInput,
):
  | { readonly run: BraidState['runs'][number]; readonly proof: NativeContextBoundaryProof }
  | undefined {
  const refused = refusedContinuation(input)
  if (refused?.record.next !== 'continue-from-actual') return undefined
  const proof = refused.record.actualBoundary
  const control = refused.source.controlRef
  if (
    proof === undefined ||
    control === undefined ||
    !runSupportsNativeContinuation(refused.source.capabilities) ||
    control.runId !== proof.runId ||
    control.provider !== proof.provider ||
    control.environmentId !== proof.environmentId ||
    control.sessionId !== proof.sessionId ||
    control.executionId !== proof.executionId ||
    control.requestDigest !== proof.requestDigest ||
    refused.source.providerSessionId !== proof.sessionId
  )
    return undefined
  return { run: refused.source, proof }
}

/**
 * The run a native continuation continues and, after the runner moved on outside Braid, the
 * boundary the provider observed. Without a given proof the caller reads one from the provider.
 */
export function nativeContinuationSource(
  input: ContinuationInput,
):
  | { readonly run: BraidState['runs'][number]; readonly proof?: NativeContextBoundaryProof }
  | undefined {
  const run = resolveNativeContinuationRun(input)
  if (run !== undefined) return { run }
  return resolveObservedBoundaryContinuation(input)
}

/**
 * After the provider refused to continue the branch's native session and no continuation from
 * an observed boundary is possible, the next message starts a fresh native session on the branch.
 * The refusal's line told the person that the new session starts without the earlier turns.
 */
export function freshSessionAfterRefusal(input: {
  readonly state: Pick<BraidState, 'runs'>
  readonly conversationId: string
  readonly branchId: string
}): boolean {
  const tip = input.state.runs
    .filter((run) => run.conversationId === input.conversationId && run.branchId === input.branchId)
    .at(-1)
  return tip?.status === 'failed' && tip.nativeContinuationRefusal?.next === 'fresh-session'
}

/**
 * A continuation that names the boundary the provider observed after a refusal goes through the
 * provider's native continuation, the only request that carries an expected boundary.
 */
export function continuesFromObservedBoundary(
  state: Pick<BraidState, 'runs'>,
  proof: NativeContextBoundaryProof | undefined,
): boolean {
  if (proof === undefined) return false
  const digest = canonicalDigest(proof)
  return state.runs.some(
    (run) =>
      run.nativeContinuationRefusal?.next === 'continue-from-actual' &&
      run.nativeContinuationRefusal.actualBoundary !== undefined &&
      canonicalDigest(run.nativeContinuationRefusal.actualBoundary) === digest,
  )
}
