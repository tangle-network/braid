import type { AgentProfile } from '@tangle-network/agent-interface'
import type { NativeContinuationPort } from './application-ports.js'
import type { SendInput, SendReceipt } from './application-types.js'
import { AppError } from './errors.js'
import { isProviderUnreachable } from './provider-values.js'
import { nativeContinuationSource } from './run-continuation.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'

export async function continueNative(
  context: NativeContinuationPort,
  input: {
    readonly operationId: string
    readonly text: string
    readonly attachments?: SendInput['attachments']
    readonly runId?: string
    readonly mode?: string
    /** The branch to continue; without it, the named run's branch or the current one. */
    readonly conversationId?: string
    readonly branchId?: string
    readonly connectionId?: string
    readonly profile?: Readonly<AgentProfile>
  },
): Promise<SendReceipt> {
  const state = context.currentState()
  const profile = input.profile ?? context.profile?.()
  const target =
    input.runId === undefined ? undefined : state.runs.find((run) => run.id === input.runId)
  if (input.runId !== undefined && target === undefined)
    throw new AppError('UNKNOWN_RUN', 'The native continuation run is unavailable')
  const resolved =
    profile === undefined
      ? undefined
      : nativeContinuationSource({
          state,
          conversationId: input.conversationId ?? target?.conversationId ?? state.conversationId,
          branchId: input.branchId ?? target?.branchId ?? state.branchId,
          profile,
          ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
        })
  const source = resolved?.run
  const sessionId = source?.providerSessionId
  if (
    !source ||
    (input.runId !== undefined && source.id !== input.runId) ||
    !sessionId ||
    !source.controlRef ||
    !context.execution.nativeBoundary
  )
    throw new AppError(
      'NATIVE_CONTINUATION_UNVERIFIED',
      'The provider cannot prove a native session boundary for this run',
    )
  // After the runner moved on outside Braid, the boundary the provider observed is the proof.
  const proof =
    resolved?.proof ??
    (await context.execution
      .nativeBoundary({
        runId: source.id,
        sessionId,
        controlRef: source.controlRef,
        ...retainedExecutionRecoveryContext(source, state.workspace),
      })
      .catch((error: unknown) => {
        if (source.status === 'failed' && !boundaryMayStillBeRead(error)) return null
        throw error
      }))
  // The provider cannot prove where the failed run left its session: the message runs in a fresh one.
  if (!proof && source.status === 'failed')
    return context.send({
      operationId: input.operationId,
      text: input.text,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      conversationId: source.conversationId,
      branchId: source.branchId,
    })
  if (!proof)
    throw new AppError(
      'NATIVE_CONTINUATION_UNVERIFIED',
      'The provider did not return a native session boundary proof',
    )
  return context.send({
    operationId: input.operationId,
    text: input.text,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    conversationId: source.conversationId,
    branchId: source.branchId,
    sessionId,
    nativeContextBoundaryProof: proof,
  })
}

/**
 * The provider did not answer about the session, so asking again later can still prove its boundary.
 * An answer that names another run, no boundary, or no session (404) proves none.
 */
function boundaryMayStillBeRead(error: unknown): boolean {
  if (isProviderUnreachable(error)) return true
  if (!(error instanceof Error)) return false
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true
  const status = (error as { readonly status?: unknown }).status
  return typeof status === 'number' && status !== 404
}
