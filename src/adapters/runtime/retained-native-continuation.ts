import {
  type AgentExactRunControlRef,
  AgentExactRunControlRefSchema,
  type NativeContextBoundaryProof,
  NativeContextBoundaryProofSchema,
  nativeContextContinuationRequestDigest,
  nativeContextContinuationTurnDigest,
} from '@tangle-network/agent-interface'
import type { RetainedRunHandle } from '@tangle-network/agent-runtime/kernel'
import { canonicalDigest } from '../../domain/canonical.js'
import { recoveredMessage } from '../../domain/recovered-message.js'
import {
  type ExecuteTurnInput,
  type NativeContinuationRefusalStatus,
  NativeContinuationRefusedError,
  type RetainedExecutionRecoveryContext,
  withObservedBoundaryAdmission,
} from '../../ports/execution.js'
import type { RetainedExecutionPlan, RetainedTurnResult } from './retained-execution-contract.js'
import { providerTurnContent } from './turn-content.js'

export interface RetainedNativeContinuation {
  readonly handle: RetainedRunHandle
  readonly terminalResult: Promise<RetainedTurnResult>
}

export function controlRefFromBoundaryProof(
  value: NativeContextBoundaryProof,
): AgentExactRunControlRef {
  const proof = NativeContextBoundaryProofSchema.parse(value)
  return AgentExactRunControlRefSchema.parse({
    runId: proof.runId,
    provider: proof.provider,
    environmentId: proof.environmentId,
    sessionId: proof.sessionId,
    executionId: proof.executionId,
    requestDigest: proof.requestDigest,
  })
}

export async function continueRetainedNative(
  plan: RetainedExecutionPlan,
  input: ExecuteTurnInput,
): Promise<RetainedNativeContinuation> {
  const proof = input.nativeContextBoundaryProof
  if (proof === undefined) throw new Error('Native continuation requires an exact boundary proof')
  const sourceControlRef = controlRefFromBoundaryProof(proof)
  if (input.sessionId !== sourceControlRef.sessionId) {
    throw new Error('Native continuation targets another provider session')
  }
  const handle = await plan.reconnect(sourceControlRef, input.signal)
  if (handle === null) throw new Error('Native continuation source is no longer available')
  if (canonicalDigest(handle.controlRef) !== canonicalDigest(sourceControlRef)) {
    throw new Error('Native continuation recovered another provider run')
  }

  const providerOptions = plan.turnOptions?.(input)
  const turn = {
    ...providerTurnContent(input.text, input.attachments),
    model: plan.model,
    ...(providerOptions === undefined ? {} : { providerOptions }),
  }
  const turnDigest = nativeContextContinuationTurnDigest(turn)
  const material = {
    operationId: input.operationId,
    turnDigest,
    run: sourceControlRef,
    expectedBoundary: NativeContextBoundaryProofSchema.parse(proof),
  }
  const request = {
    ...material,
    requestDigest: nativeContextContinuationRequestDigest(material),
  }
  const continuation = handle.beginNativeContinuation(request, { ...turn, signal: input.signal })
  void continuation.result.catch(() => undefined)
  let admission: unknown
  try {
    admission = await continuation.admission
  } catch (error) {
    const failure = await refusalOrError(error, continuation.result, request.expectedBoundary)
    throw failure instanceof NativeContinuationRefusedError
      ? await withObservedBoundaryAdmission(failure, plan.admitsObservedBoundary)
      : failure
  }
  const admitted = AgentExactRunControlRefSchema.parse(admission)
  assertAdvancedControlRef(sourceControlRef, admitted)
  if (canonicalDigest(handle.controlRef) !== canonicalDigest(admitted)) {
    throw new Error('Native continuation handle did not advance to the admitted run')
  }
  const terminalResult = continuation.result.then((outcome) => {
    if (
      outcome.acknowledgement.status !== 'accepted' &&
      outcome.acknowledgement.status !== 'replayed'
    ) {
      throw new Error(`Native continuation was ${outcome.acknowledgement.status}`)
    }
    if (!('controlRef' in outcome) || !('result' in outcome)) {
      throw new Error('Native continuation omitted its exact result')
    }
    const next = AgentExactRunControlRefSchema.parse(outcome.controlRef)
    assertAdvancedControlRef(sourceControlRef, next)
    if (canonicalDigest(admitted) !== canonicalDigest(next)) {
      throw new Error('Native continuation result changed its admitted run reference')
    }
    if (canonicalDigest(handle.controlRef) !== canonicalDigest(next)) {
      throw new Error('Native continuation handle did not advance to the result run')
    }
    return outcome.result
  })
  void terminalResult.catch(() => undefined)
  return { handle, terminalResult }
}

const NOT_ADMITTED = 'RETAINED_NATIVE_CONTINUATION_NOT_ADMITTED'

const REFUSAL_STATUSES: ReadonlySet<string> = new Set<NativeContinuationRefusalStatus>([
  'boundary_mismatch',
  'conflict',
  'unknown_session',
  'unverified',
  'transport_failure',
])

/**
 * Runtime rejects the admission of a continuation the provider answered with anything but
 * acceptance. Newer runtimes carry that answer on the error as `acknowledgement`; older ones
 * drop it, but the continuation's result has already settled with it, since the rejection is
 * raised from that result. A transport failure the provider calls retryable stays an error, so
 * recovery may ask again; every other answer is a refusal the same operation would only repeat.
 */
async function refusalOrError(
  error: unknown,
  result: Promise<{ readonly acknowledgement: unknown }>,
  expectedBoundary: NativeContextBoundaryProof,
): Promise<unknown> {
  if (property(error, 'code') !== NOT_ADMITTED) return error
  const acknowledgement =
    property(error, 'acknowledgement') ??
    (await result.then(
      (outcome) => outcome.acknowledgement,
      () => undefined,
    ))
  const status = property(acknowledgement, 'status')
  // Not admitted, with no answer left to read: the operation was still refused.
  if (status === undefined) return new NativeContinuationRefusedError({ expectedBoundary })
  if (typeof status !== 'string' || !REFUSAL_STATUSES.has(status)) return error
  if (status === 'transport_failure' && property(acknowledgement, 'retryable') !== false)
    return error
  const message = property(acknowledgement, 'message')
  const actual = NativeContextBoundaryProofSchema.safeParse(
    property(acknowledgement, 'actualBoundary'),
  )
  return new NativeContinuationRefusedError({
    status: status as NativeContinuationRefusalStatus,
    ...(typeof message === 'string' ? { providerMessage: message } : {}),
    expectedBoundary,
    ...(actual.success ? { actualBoundary: actual.data } : {}),
  })
}

function property(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}

function assertAdvancedControlRef(
  initial: AgentExactRunControlRef,
  next: AgentExactRunControlRef,
): void {
  if (
    next.provider !== initial.provider ||
    next.environmentId !== initial.environmentId ||
    next.sessionId !== initial.sessionId
  ) {
    throw new Error('Native continuation moved to another provider session')
  }
  if (next.runId === initial.runId && next.executionId === initial.executionId) {
    throw new Error('Native continuation did not return a new exact run execution')
  }
}

export function nativeContinuationInputFromRecovery(
  runId: string,
  recovery: RetainedExecutionRecoveryContext,
  signal: AbortSignal,
):
  | (ExecuteTurnInput & { readonly nativeContextBoundaryProof: NativeContextBoundaryProof })
  | undefined {
  const receipt = recovery.receipt
  const parsed = NativeContextBoundaryProofSchema.safeParse(receipt?.nativeContextBoundaryProof)
  if (receipt === undefined || !parsed.success) return undefined
  const proof = parsed.data
  const { text, attachments } = recoveredMessage(receipt.requested, recovery.sent)
  return {
    operationId: receipt.operationId,
    runId,
    turnId: receipt.turnId,
    text,
    ...(attachments === undefined ? {} : { attachments }),
    profile: recovery.sent?.profile ?? receipt.requested.profile,
    ...(receipt.requested.mode === undefined ? {} : { mode: receipt.requested.mode }),
    ...(receipt.requested.interactions === undefined
      ? {}
      : { interactions: receipt.requested.interactions }),
    ...(receipt.requested.connectionId === undefined
      ? {}
      : { connectionId: receipt.requested.connectionId }),
    ...(receipt.requested.workspaceRequest === undefined
      ? {}
      : { workspaceRequest: receipt.requested.workspaceRequest }),
    ...(receipt.requested.workspaceRoot === undefined
      ? recovery.workspaceRoot === undefined
        ? {}
        : { workspaceRoot: recovery.workspaceRoot }
      : { workspaceRoot: receipt.requested.workspaceRoot }),
    sessionId: proof.sessionId,
    signal,
    nativeContextBoundaryProof: proof,
  }
}
