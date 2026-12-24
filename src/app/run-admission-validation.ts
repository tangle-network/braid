import {
  type AgentProfile,
  NativeContextBoundaryProofSchema,
} from '@tangle-network/agent-interface'
import { snapshotAgentProfile } from '@tangle-network/agent-interface/profile-snapshot'
import { canonicalAgentProfileDigestHex } from '../adapters/agent-interface/profile-runtime.js'
import { canonicalDigest } from '../domain/canonical.js'
import type { RunAdmissionReceipt, RunCapabilities } from '../domain/receipts.js'
import { attachmentPartTypes } from '../domain/turn-input.js'
import type {
  ExecuteTurnInput,
  ExecutionAdmission,
  ExecutionCapabilities,
} from '../ports/execution.js'
import { DEFAULT_RUN_CAPABILITIES, UNKNOWN_RUN_CAPABILITIES } from '../ports/execution.js'
import type { AdmissionPort, ExecutionAccess, StateReader } from './application-ports.js'
import type { SendInput } from './application-types.js'
import { AppError } from './errors.js'
import {
  branchHistoryBlocked,
  branchHistoryRefusal,
  nativeContinuationSource,
} from './run-continuation.js'

export { validateContextPlan } from './run-admission-context.js'

export function validateNativeProof(
  context: StateReader & ExecutionAccess,
  input: SendInput &
    Pick<ExecuteTurnInput, 'profile' | 'connectionId'> & {
      readonly sessionSource?: 'caller' | 'continuation'
    },
): void {
  if (!input.nativeContextBoundaryProof) {
    if (
      input.sessionId !== undefined &&
      input.sessionSource !== 'continuation' &&
      input.portableContextTransferRequest === undefined
    )
      throw new AppError(
        'NATIVE_CONTINUATION_UNVERIFIED',
        'A caller-supplied provider session requires a valid native context boundary proof',
      )
    return
  }
  const parsed = NativeContextBoundaryProofSchema.safeParse(input.nativeContextBoundaryProof)
  if (!parsed.success)
    throw new AppError(
      'NATIVE_CONTINUATION_UNVERIFIED',
      'The native continuation proof is malformed',
    )
  const proof = parsed.data
  const state = context.currentState()
  const resolved = nativeContinuationSource({
    state,
    conversationId: input.conversationId ?? state.conversationId,
    branchId: input.branchId ?? state.branchId,
    profile: input.profile,
    ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
  })
  const source = resolved?.run
  const control = source?.controlRef
  // A continuation after the runner moved on names exactly the boundary the provider observed.
  if (resolved?.proof !== undefined && canonicalDigest(resolved.proof) !== canonicalDigest(proof))
    throw new AppError(
      'NATIVE_CONTINUATION_UNVERIFIED',
      'The native continuation proof is not the boundary the provider observed',
    )
  const proofMatchesControl =
    control !== undefined &&
    control.runId === proof.runId &&
    control.provider === proof.provider &&
    control.environmentId === proof.environmentId &&
    control.sessionId === proof.sessionId &&
    control.executionId === proof.executionId &&
    control.requestDigest === proof.requestDigest
  if (
    !source ||
    !proofMatchesControl ||
    !input.sessionId ||
    source.providerSessionId !== proof.sessionId ||
    input.sessionId !== proof.sessionId
  )
    throw new AppError(
      'NATIVE_CONTINUATION_UNVERIFIED',
      'The native continuation proof is not bound to the ended run at this branch tip',
    )
}

export function validateExecutionContext(
  state: ReturnType<StateReader['currentState']>,
  input: ExecuteTurnInput,
  admission: ExecutionAdmission | undefined,
  conversationId = state.conversationId,
  branchId = state.branchId,
): void {
  const blocked = branchHistoryBlocked({
    state,
    conversationId,
    branchId,
    profile: input.profile,
    ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
    portableContext: admission?.materializationReceipt?.portableContext,
    // An accepted context transfer carried the branch history into this session.
    continuesSession:
      input.sessionId !== undefined &&
      (input.contextBoundary === undefined || input.contextTransferReceipt !== undefined),
  })
  if (blocked)
    throw new AppError(
      'CONTEXT_TRANSFER_UNAVAILABLE',
      branchHistoryRefusal(state, conversationId, branchId),
    )
}

/** Refuse a turn whose files or images the admitted provider would not carry to the runner. */
export function validateAttachments(
  attachments: ExecuteTurnInput['attachments'],
  capabilities: RunCapabilities,
): void {
  if (attachments === undefined || attachments.length === 0) return
  const carried = capabilities.inputParts ?? []
  const refused = attachmentPartTypes(attachments).filter((type) => !carried.includes(type))
  if (refused.length === 0) return
  throw new AppError(
    'ATTACHMENTS_UNSUPPORTED',
    `This connection does not accept ${refused.join(' or ')} attachments; send the turn without them`,
  )
}

export function validateProfile(profile: Readonly<AgentProfile>): void {
  try {
    snapshotAgentProfile(profile)
  } catch (error) {
    throw new AppError(
      'PROFILE_INVALID',
      error instanceof Error ? error.message : 'The selected profile is invalid',
    )
  }
}

export function admissionProfileDigest(profile: Readonly<AgentProfile>): string {
  return canonicalAgentProfileDigestHex(profile)
}

export function validateAdmissionDigests(
  receipt: RunAdmissionReceipt,
  admission: ExecutionAdmission | undefined,
  exactRequestDigest: string,
  exactProfileDigest: string,
): void {
  if (!admission) return
  if (admission.requestDigest !== undefined && admission.requestDigest !== exactRequestDigest)
    throw new AppError(
      'ADMISSION_DIGEST_MISMATCH',
      'Provider request digest did not match admission',
    )
  if (admission.profileDigest !== undefined && admission.profileDigest !== exactProfileDigest)
    throw new AppError(
      'ADMISSION_DIGEST_MISMATCH',
      'Provider profile digest did not match admission',
    )
  if (
    admission.capabilitiesDigest !== undefined &&
    admission.capabilitiesDigest !== receipt.capabilitiesDigest
  )
    throw new AppError(
      'ADMISSION_DIGEST_MISMATCH',
      'Provider capability digest did not match admission',
    )
  if (
    admission.materializationDigest !== undefined &&
    admission.materializationDigest !== receipt.materializationDigest
  )
    throw new AppError(
      'ADMISSION_DIGEST_MISMATCH',
      'Provider materialization digest did not match admission',
    )
}

export function resolveSyncAdmission(
  context: AdmissionPort,
  input: ExecuteTurnInput,
): ExecutionAdmission | undefined {
  const rawAdmission = context.execution.admit?.(input)
  if (isPromiseLike(rawAdmission))
    throw new AppError('ASYNC_ADMISSION_REQUIRED', 'Run admission must be awaited before dispatch')
  return rawAdmission
}

export async function resolveAsyncAdmission(
  context: AdmissionPort,
  input: ExecuteTurnInput,
): Promise<ExecutionAdmission | undefined> {
  return context.execution.admit ? await context.execution.admit(input) : undefined
}

export function resolveSyncCapabilities(
  context: ExecutionAccess,
  input: ExecuteTurnInput,
): RunCapabilities {
  const source = context.execution.capabilities
  const capabilities =
    typeof source === 'function'
      ? source(input)
      : source === undefined
        ? UNKNOWN_RUN_CAPABILITIES
        : capabilitiesFromLegacy(source)
  if (isPromiseLike(capabilities))
    throw new AppError(
      'ASYNC_ADMISSION_REQUIRED',
      'Provider capabilities must be awaited before dispatch',
    )
  if (!capabilities) return UNKNOWN_RUN_CAPABILITIES
  assertRunCapabilities(capabilities)
  return capabilities
}

export async function resolveAsyncCapabilities(
  context: ExecutionAccess,
  input: ExecuteTurnInput,
): Promise<RunCapabilities> {
  const source = context.execution.capabilities
  const capabilities =
    typeof source === 'function'
      ? await source(input)
      : source === undefined
        ? UNKNOWN_RUN_CAPABILITIES
        : capabilitiesFromLegacy(source)
  if (!capabilities) return UNKNOWN_RUN_CAPABILITIES
  assertRunCapabilities(capabilities)
  return capabilities
}

function assertRunCapabilities(value: RunCapabilities): void {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof value.streaming?.live !== 'boolean' ||
    typeof value.streaming?.replay !== 'boolean' ||
    typeof value.controls?.cancel !== 'boolean' ||
    typeof value.controls?.queue !== 'boolean' ||
    typeof value.events?.sequence !== 'boolean'
  )
    throw new AppError('ADMISSION_UNAVAILABLE', 'Provider capabilities were malformed')
}

function capabilitiesFromLegacy(capabilities: ExecutionCapabilities): RunCapabilities {
  return {
    ...DEFAULT_RUN_CAPABILITIES,
    controls: { ...DEFAULT_RUN_CAPABILITIES.controls, cancel: capabilities.cancel },
  }
}

export function isPromiseLike<T>(value: T | Promise<T> | undefined): value is Promise<T> {
  return Boolean(value && typeof (value as Promise<T>).then === 'function')
}
