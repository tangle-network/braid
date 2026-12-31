import {
  type AgentExactRunControlRef,
  type AgentInteractiveSessionStart,
  AgentInteractiveSessionStartSchema,
  type AgentProfile,
  exactAgentInteractiveSessionStart,
  type WorkspaceRequest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironmentCapabilities,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import type {
  RetainedInteractiveAdmission,
  RetainedInteractiveAdmissionHook,
  RetainedInteractiveStartedAdmission,
} from '@tangle-network/agent-runtime/kernel'
import { workspaceRequestDigest } from '../../app/workspace-request.js'
import { canonicalDigest } from '../../domain/canonical.js'
import { publicMaterializationReceipt } from '../../domain/materialization-receipt.js'
import type { RunAdmissionReceipt } from '../../domain/receipts.js'
import type { ConnectionResourceRequest } from '../../domain/entities.js'
import type { RetainedRunAdmissionRecord } from '../../domain/run-contracts.js'
import type {
  ExecutionPort,
  RetainedRunAdmissionRecorder,
  RunCapabilities,
} from '../../ports/execution.js'
import { maskedCopyError } from './message-to-send-again.js'
import type { ExecutionObservationSource } from './prepared-execution.js'
import { stableProviderId } from './production-backend-common.js'
import { BRAID_SANDBOX_OWNER } from './tangle-sandbox-retention.js'

/**
 * What the terminal port needs from a resolved connection, whichever provider runs the runner's
 * terminal: a Tangle Sandbox, or a CLI Bridge on this machine.
 */
export interface PreparedTerminalConnection {
  readonly profile: Readonly<AgentProfile>
  readonly model: string
  readonly runner: string
  readonly provider: AgentEnvironmentProvider
  readonly capabilities: AgentEnvironmentCapabilities
  readonly observation: ExecutionObservationSource
  /** Absent where the provider keeps a session until its runner exits or a stop ends it. */
  readonly idleTtlSeconds?: number
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  /** Connection-owned compute request sent with every environment create. */
  readonly resourceRequest?: ConnectionResourceRequest
  /** Connection-owned stored secret names granted with every environment create. */
  readonly secretNames?: readonly string[]
  /** Where the runner starts, for a provider that runs it on this machine. */
  readonly cwd?: string
  /**
   * True where the runner is a process of the provider's host and not of the environment:
   * releasing the environment ends nothing there, and only a stop the provider confirms ends the
   * run. Absent where Braid creates an environment for the run alone, as on a Tangle Sandbox.
   */
  readonly runnerOutlivesEnvironment?: boolean
  /** The profile a terminal start may carry, where the provider refuses every other field. */
  readonly startProfile?: (profile: Readonly<AgentProfile>) => Readonly<AgentProfile>
}

type StatusInput = Parameters<NonNullable<ExecutionPort['status']>>[0]
type ReconnectInput = Parameters<NonNullable<ExecutionPort['reconnect']>>[0]

export type TangleInteractiveRecoveryInput = StatusInput &
  Partial<
    Pick<ReconnectInput, 'after' | 'afterSequence' | 'dispatchLimitMs' | 'onRetainedAdmission'>
  >

export function assertInteractiveProvider(prepared: PreparedTerminalConnection): void {
  const interactive = prepared.capabilities.interactiveAgent
  if (
    interactive?.start !== true ||
    interactive.control !== true ||
    interactive.status !== true ||
    interactive.attach !== true ||
    interactive.reattach !== true ||
    interactive.sendPrompt !== true ||
    interactive.input !== true ||
    interactive.resize !== true ||
    interactive.stop !== true
  ) {
    throw new Error(
      `The selected connection offers no native terminal for ${prepared.runner}: ${prepared.provider.name} does not report exact interactive agents`,
    )
  }
}

export function interactiveRunCapabilities(prepared: PreparedTerminalConnection): RunCapabilities {
  const { interactions: _interactions, ...environment } = prepared.capabilities
  const steer = prepared.capabilities.interactiveAgent?.sendPrompt === true
  return Object.freeze({
    streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
    sessions: { continue: true, messages: false },
    controls: { cancel: true, steer, queue: false, status: true, recreate: true },
    events: { stableIdentity: true, sequence: true, cursor: true },
    usage: false,
    environment,
  })
}

export function interactiveMaterializationReceipt(
  prepared: PreparedTerminalConnection,
): Readonly<Record<string, unknown>> {
  const workspaceRequestDigestValue = workspaceRequestDigest(prepared.workspaceRequest)
  const resourceRequestDigest =
    prepared.resourceRequest === undefined ? undefined : canonicalDigest(prepared.resourceRequest)
  const grantedNamesDigest =
    prepared.secretNames === undefined ? undefined : canonicalDigest(prepared.secretNames)
  return publicMaterializationReceipt({
    provider: prepared.provider.name,
    backend: 'environment-provider',
    surface: 'interactive-agent',
    lifecycle: 'retained',
    execution: 'agent-runtime-retained-interactive',
    cleanup: 'explicit',
    continuity: 'session',
    ...(prepared.idleTtlSeconds === undefined ? {} : { idleTtlSeconds: prepared.idleTtlSeconds }),
    model: prepared.model,
    runner: prepared.runner,
    ...(workspaceRequestDigestValue === undefined
      ? {}
      : { workspaceRequestDigest: workspaceRequestDigestValue }),
    ...(resourceRequestDigest === undefined ? {} : { resourceRequestDigest }),
    ...(grantedNamesDigest === undefined ? {} : { grantedNamesDigest }),
  })
}

export function interactiveEnvironment(prepared: PreparedTerminalConnection, runId: string) {
  const { profile, startProfile } = prepared
  return {
    profile: startProfile === undefined ? profile : startProfile(profile),
    backend: prepared.runner,
    name: stableProviderId('braid-interactive-', runId),
    metadata: {
      owner: BRAID_SANDBOX_OWNER,
      lifecycle: 'retained',
      surface: 'interactive-agent',
    },
    ...(prepared.workspaceRequest === undefined ? {} : { workspace: prepared.workspaceRequest }),
    ...(prepared.resourceRequest === undefined ? {} : { resources: prepared.resourceRequest }),
    ...(prepared.secretNames === undefined ? {} : { secrets: [...prepared.secretNames] }),
    idempotencyKey: interactiveEnvironmentIdempotencyKey(runId),
  }
}

export function interactiveIdempotencyKey(runId: string): string {
  return stableProviderId('interactive-braid-', runId)
}

function interactiveEnvironmentIdempotencyKey(runId: string): string {
  return stableProviderId('env-braid-interactive-', runId)
}

/**
 * The admission with the two keys of the first start. The journal masks every field named like a
 * key, so a saved admission holds a marker there, and Runtime refuses to recover from it.
 */
export function withInteractiveKeys<
  Admission extends Exclude<RetainedInteractiveAdmission, RetainedInteractiveStartedAdmission>,
>(admission: Admission, runId: string): Admission {
  return {
    ...admission,
    idempotencyKey: interactiveEnvironmentIdempotencyKey(runId),
    interactiveIdempotencyKey: interactiveIdempotencyKey(runId),
  }
}

/**
 * The start request to repeat for an environment that already exists. The journal masks the prompt
 * and the profile of the saved request, so both come from what this process sent. After a restart
 * the saved request counts only while it still has its own digests.
 */
export function startRequestToRepeat(
  saved: AgentInteractiveSessionStart,
  sent: TangleInteractiveRecoveryInput['sent'],
  profile: Readonly<AgentProfile>,
): AgentInteractiveSessionStart {
  if (sent !== undefined)
    return AgentInteractiveSessionStartSchema.parse({
      ...saved,
      profile,
      ...(sent.text.trim() === '' ? {} : { initialPrompt: sent.text }),
    })
  try {
    return exactAgentInteractiveSessionStart(saved)
  } catch {
    throw maskedCopyError()
  }
}

export function requireAdmissionRecorder(
  recorder: RetainedRunAdmissionRecorder | undefined,
): RetainedInteractiveAdmissionHook {
  if (recorder === undefined) {
    throw new Error('Retained Tangle interactive execution requires a durable admission recorder')
  }
  return (admission) => recorder(admission)
}

export function requireRecoveryReceipt(
  input: RunAdmissionReceipt | undefined,
): RunAdmissionReceipt {
  if (input === undefined) {
    throw new Error('Interactive intent recovery requires the original run receipt')
  }
  return input
}

export function requireInteractiveAdmission(
  value: RetainedRunAdmissionRecord | undefined,
): RetainedInteractiveAdmission {
  switch (value?.phase) {
    case 'interactive_intent':
    case 'interactive_environment':
    case 'interactive_started':
      return value
    default:
      throw new Error('Interactive recovery requires a canonical interactive admission')
  }
}

export function interactiveAdmissionOrUndefined(
  value: RetainedRunAdmissionRecord | undefined,
): RetainedInteractiveAdmission | undefined {
  if (value === undefined) return undefined
  return requireInteractiveAdmission(value)
}

export function interactiveSessionId(admission: RetainedInteractiveAdmission): string | undefined {
  if (admission.phase === 'interactive_intent') return admission.sessionId
  return admission.phase === 'interactive_environment'
    ? admission.request.run.sessionId
    : admission.ref.run.sessionId
}

export function assertInteractiveAdmissionMatchesInput(
  admission: RetainedInteractiveAdmission,
  input: Pick<TangleInteractiveRecoveryInput, 'providerSessionId' | 'controlRef'>,
): void {
  if (admission.phase === 'interactive_started') {
    assertStartedAdmissionMatchesInput(admission, input)
    return
  }
  const sessionId = interactiveSessionId(admission)
  if (input.providerSessionId !== undefined && input.providerSessionId !== sessionId) {
    throw new Error('Interactive provider session conflicts with the saved admission')
  }
  if (input.controlRef !== undefined) {
    throw new Error('Interactive control reference conflicts with the saved admission')
  }
}

export function assertStartedAdmissionMatchesInput(
  admission: RetainedInteractiveStartedAdmission,
  input: Pick<TangleInteractiveRecoveryInput, 'providerSessionId' | 'controlRef'>,
): void {
  if (
    input.providerSessionId !== undefined &&
    input.providerSessionId !== admission.ref.run.sessionId
  ) {
    throw new Error('Interactive provider session conflicts with the saved process reference')
  }
  if (
    input.controlRef !== undefined &&
    canonicalDigest(input.controlRef) !== canonicalDigest(admission.ref.run)
  ) {
    throw new Error('Interactive control reference conflicts with the saved process reference')
  }
}

export function assertExactControl(
  input: {
    readonly providerSessionId?: string
    readonly controlRef?: AgentExactRunControlRef
  },
  actual: AgentExactRunControlRef | undefined,
): void {
  if (
    (input.providerSessionId !== undefined || input.controlRef !== undefined) &&
    actual === undefined
  ) {
    throw new Error('Interactive exact control reference is unavailable')
  }
  if (
    input.providerSessionId !== undefined &&
    actual !== undefined &&
    input.providerSessionId !== actual.sessionId
  ) {
    throw new Error('Interactive provider session conflicts with the saved run')
  }
  if (
    input.controlRef !== undefined &&
    actual !== undefined &&
    canonicalDigest(input.controlRef) !== canonicalDigest(actual)
  ) {
    throw new Error('Interactive control reference conflicts with the saved run')
  }
}
