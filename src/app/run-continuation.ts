import type { AgentProfile } from '@tangle-network/agent-interface'
import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import type { BraidState } from '../domain/state.js'
import { type ExecuteTurnInput, runSupportsNativeContinuation } from '../ports/execution.js'

export interface ContinuationInput {
  readonly state: BraidState
  readonly conversationId: string
  readonly branchId: string
  readonly profile: Readonly<AgentProfile>
  readonly connectionId?: string
}

/** Return a fully observed completed or failed branch tip with matching identity. */
function continuationRunFor(input: ContinuationInput): BraidState['runs'][number] | undefined {
  const previous = input.state.runs
    .filter((run) => run.conversationId === input.conversationId && run.branchId === input.branchId)
    .at(-1)
  if (
    previous === undefined ||
    (previous.status !== 'completed' && previous.status !== 'failed') ||
    !previous.complete
  )
    return undefined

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
 * recorded profile/connection identity. A failed turn can reuse an ordinary resumable session;
 * providers requiring an exact native boundary still need a completed predecessor and its proof.
 */
export function continuationSessionFor(input: ContinuationInput): string | undefined {
  const previous = continuationRunFor(input)
  if (
    previous === undefined ||
    previous.providerSessionId === undefined ||
    !previous.capabilities.sessions.continue ||
    (previous.status === 'failed' &&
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

/** Return the only run eligible for an exact native continuation. */
export function resolveNativeContinuationRun(
  input: ContinuationInput,
): BraidState['runs'][number] | undefined {
  const previous = continuationRunFor(input)
  if (
    previous === undefined ||
    previous.status !== 'completed' ||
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
export function branchHistoryBlocked(input: {
  readonly state: BraidState
  readonly conversationId: string
  readonly branchId: string
  readonly portableContext: unknown
  readonly continuesSession: boolean
}): boolean {
  return (
    input.portableContext === 'unavailable' &&
    !input.continuesSession &&
    branchHasVisibleHistory(input)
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
  const ended = tip === undefined ? undefined : ENDED_WITHOUT_COMPLETION[tip.status]
  const cause =
    ended === undefined
      ? "This connection can't carry this branch's history into a new session"
      : `The last run on this branch ${ended}, and this connection continues a branch only after a completed run`
  return `${cause}. Start a new conversation with /new to keep working on this connection.`
}
