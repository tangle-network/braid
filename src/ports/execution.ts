import type {
  AgentEnvironmentCapabilities,
  AgentExactRunControlRef,
  AgentProfile,
  AgentWorkspaceBranching,
  AgentWorkspaceBranchingProvider,
  ConfidentialAttestationVerifier,
  ContextTransferReceipt,
  ContextTransferRequest,
  ContextTransferResult,
  InteractionResponseCommand,
  NativeContextBoundaryProof,
  PortableContextPlanRequest,
  PortableContextPlanResult,
  WorkspaceRequest,
} from '@tangle-network/agent-interface'
import type { TurnUsage } from '../domain/entities.js'
import type { NativeContinuationRefusalStatus } from '../domain/native-continuation-refusal.js'
import type { NativeSessionSummary } from '../domain/native-sessions.js'
import type { RunAdmissionReceipt } from '../domain/receipts.js'
import type {
  RequestedInteractions,
  RetainedRunAdmissionRecord,
  RetainedRunAdmissionRecorder,
  RunCapabilities,
} from '../domain/run-contracts.js'
import type { RunnerCommand } from '../domain/runner-commands.js'
import type { BraidRuntimeEvent, RuntimeEventEnvelope } from '../domain/runtime-events.js'
import type { RunStatus } from '../domain/state.js'
import type { TurnAttachment } from '../domain/turn-input.js'

export type { RequestedInteractions, RunCapabilities } from '../domain/receipts.js'

export interface ExecuteTurnInput {
  readonly operationId: string
  readonly runId: string
  /** The durable turn identity shared by initial dispatch and recovery, when admitted. */
  readonly turnId?: string
  readonly text: string
  /** Files and images sent with the text. A provider receives them as canonical input parts. */
  readonly attachments?: readonly TurnAttachment[]
  readonly profile: Readonly<AgentProfile>
  /** Selected branch mode captured before admission. */
  readonly mode?: string
  /** Exact per-turn interaction posture derived from admitted capabilities. */
  readonly interactions?: RequestedInteractions
  readonly connectionId?: string
  readonly expectedConnectionDigest?: string
  /** Provider-neutral remote workspace request. Separate from local workspaceRoot. */
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  readonly workspaceRoot?: string
  readonly signal: AbortSignal
  readonly sessionId?: string
  /**
   * The provider document the session named by `sessionId` last ran under, when a run recorded
   * one. A provider whose route for new sessions changed reads it to keep this session on the
   * route it began on.
   */
  readonly sessionEnvironment?: AgentEnvironmentCapabilities
  /**
   * The runner's own session the provider session of this turn resumes. It is part of how that
   * provider session is created, so every turn of the session carries the same value.
   */
  readonly nativeSessionId?: string
  readonly after?: string
  readonly afterSequence?: number
  readonly contextBoundary?: string
  /** Exact provider proof required for one retry-safe same-session turn. */
  readonly nativeContextBoundaryProof?: NativeContextBoundaryProof
  /** Canonical context transfer request for a fresh destination session. */
  readonly contextTransferReceipt?: ContextTransferReceipt
  readonly contextTransfer?: ContextTransferRequest
  readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
  /** A retained adapter gives up on an unanswered message after this; see `ExecutionPort`. */
  readonly dispatchLimitMs?: number
}

export type { RetainedRunAdmissionRecord, RetainedRunAdmissionRecorder }

/** Which runner's own sessions to list: the selection a new conversation's first turn would use. */
export interface NativeSessionsInput {
  readonly profile: Readonly<AgentProfile>
  readonly connectionId?: string
  readonly workspaceRoot?: string
  /** At most this many; the provider decides when absent. */
  readonly limit?: number
  readonly signal?: AbortSignal
}

export interface ExecutionAdmission {
  readonly capabilities?: RunCapabilities
  readonly provider?: string
  readonly environmentId?: string
  readonly providerSessionId?: string
  readonly materializationReceipt?: Readonly<Record<string, unknown>>
  readonly warnings?: readonly string[]
  readonly requestDigest?: string
  readonly profileDigest?: string
  readonly capabilitiesDigest?: string
  readonly materializationDigest?: string
}

/**
 * Optional provider-owned context planning and transfer operations.
 *
 * The payloads remain the canonical agent-interface contracts; this port only
 * describes how Braid reaches an adapter that implements them.
 */
export interface ContextTransferExecutionPort {
  readonly supports?: (
    destination: ContextTransferRequest['plan']['destination'],
    target?: { readonly connectionId: string; readonly connectionDigest?: string },
  ) => Promise<boolean>
  readonly plan?: (input: PortableContextPlanRequest) => Promise<PortableContextPlanResult>
  readonly transfer?: (
    input: ContextTransferRequest,
    target?: { readonly connectionId: string; readonly connectionDigest?: string },
  ) => Promise<ContextTransferResult>
  readonly lookup?: (
    input: ContextTransferRequest,
    target?: { readonly connectionId: string; readonly connectionDigest?: string },
  ) => Promise<ContextTransferResult | undefined>
}

export interface ProviderRunSnapshot {
  readonly runId: string
  readonly status: RunStatus
  readonly sessionId?: string
  readonly cursor?: string
  readonly finalText?: string
  readonly usage?: TurnUsage
  readonly error?: string
  readonly detail?: string
}

/** Durable public data needed to reconstruct one retained execution after restart. */
export interface RetainedExecutionRecoveryContext {
  readonly retainedAdmission?: RetainedRunAdmissionRecord
  readonly receipt?: RunAdmissionReceipt
  /**
   * What this process sent. The receipt keeps a copy with secrets and metadata masked, so after a
   * restart only that copy is left.
   */
  readonly sent?: Pick<ExecuteTurnInput, 'profile' | 'text' | 'attachments'>
  /**
   * The person cancelled the message, sent later ones, or was told that Braid does not send it
   * again: recovery finds its run and never sends it.
   */
  readonly withdrawn?: true
  /** Receipt-bound remote workspace request; absent on legacy receipts. */
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  readonly workspaceRoot?: string
}

/** Select the source run's connection before asking its provider for a workspace handle. */
export interface WorkspaceBranchingExecutionProvider extends AgentWorkspaceBranchingProvider {
  forEnvironment(
    sourceEnvironmentId: string,
    operation?: NonNullable<Parameters<AgentWorkspaceBranchingProvider['forEnvironment']>[1]> &
      RetainedExecutionRecoveryContext & {
        readonly runId?: string
        readonly controlRef?: AgentExactRunControlRef
      },
  ): Promise<AgentWorkspaceBranching | null>
}

/** The detail of a refused steer whose run takes no input any more: the runner never got it. */
export const STEER_NOT_LIVE = 'STEER_NOT_LIVE'

export interface ControlAcknowledgement {
  readonly operationId: string
  readonly outcome: 'accepted' | 'already-applied' | 'rejected' | 'unknown'
  readonly detail?: string
  /**
   * What the provider reported the run used, read by a stop before it releases the run's
   * environment. It reaches the journal from the process that sent the stop and is kept nowhere
   * else: after a crash between the two, the run keeps what its journal had counted.
   */
  readonly usage?: TurnUsage
}

export interface CancelRunInput extends RetainedExecutionRecoveryContext {
  readonly operationId: string
  readonly runId: string
  readonly providerSessionId?: string
  readonly controlRef?: AgentExactRunControlRef
  readonly reason?: string
}

export type CancelRunResult =
  | { readonly status: 'cancelled' }
  | { readonly status: 'unknown'; readonly reason: string }

export interface ExecutionCapabilities {
  readonly cancel: boolean
}

/**
 * How long one message waits for its provider to answer it, and how long a provider that answers
 * "not ready" is asked again. Both happen on a host under load, where a runner takes minutes to
 * start: nine fleet lanes ended as unknown on "not ready" while their runners worked on
 * (2026-12-15 to 12-27). A connection can also stay open and never answer. The start of a native
 * terminal has this long for each of its steps, the environment and the runner.
 */
export const DEFAULT_DISPATCH_LIMIT_MS = 300_000

export interface ExecutionPort {
  /** Whether Braid must use the pending admission path for this adapter. */
  readonly admissionMode?: 'sync' | 'async'
  readonly capabilities?:
    | ExecutionCapabilities
    | ((input: ExecuteTurnInput) => RunCapabilities | Promise<RunCapabilities>)
  /** Silence, in milliseconds, after which Braid checks the provider; defaults to 45 seconds. */
  readonly streamIdleMs?: number
  /** Deadline for the provider status read that follows a silent stream; defaults to 15 seconds. */
  readonly statusTimeoutMs?: number
  /** Replaces `DEFAULT_DISPATCH_LIMIT_MS`. */
  readonly dispatchLimitMs?: number
  /** Wait for the exact result after the provider reports its run ended; defaults to 75 seconds. */
  readonly resultIdleMs?: number
  /**
   * Silence after which Braid says that the runner has gone quiet, on a run its provider still
   * reports live; the run stays open. Defaults to 5 minutes.
   */
  readonly silenceLimitMs?: number
  /** That silence while a tool call the runner started has not returned; defaults to 60 minutes. */
  readonly toolSilenceLimitMs?: number
  /**
   * That silence after which a waiting message makes Braid cancel the run, when no tool call runs,
   * no background work holds the run and no question is open; defaults to 60 minutes.
   */
  readonly hungLimitMs?: number
  /** Current published agent-runtime path. Braid consumes normalized events only. */
  streamTurn(input: ExecuteTurnInput): AsyncIterable<BraidRuntimeEvent | RuntimeEventEnvelope>
  admit?(input: ExecuteTurnInput): ExecutionAdmission | Promise<ExecutionAdmission>
  cancelRun?(
    input: CancelRunInput & { readonly reason?: string; readonly signal?: AbortSignal },
  ): Promise<ControlAcknowledgement | CancelRunResult>
  detachRun?(
    input: {
      readonly runId: string
      readonly operationId: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly cursor?: string
      readonly signal?: AbortSignal
    } & RetainedExecutionRecoveryContext,
  ): Promise<ControlAcknowledgement>
  steerRun?(
    input: {
      readonly runId: string
      readonly operationId: string
      readonly text: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal?: AbortSignal
    } & RetainedExecutionRecoveryContext,
  ): Promise<ControlAcknowledgement>
  status?(
    input: {
      readonly runId: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal?: AbortSignal
      /**
       * The caller needs only whether the run is live or ended. A provider may read a whole
       * ended run to report its result, which a stall probe must not wait for.
       */
      readonly statusOnly?: boolean
    } & RetainedExecutionRecoveryContext,
  ): Promise<ProviderRunSnapshot | null>
  /**
   * The slash commands the runner advertises for a run's provider session, as its provider
   * lists them. Absent, or an empty answer, means Braid offers no runner command.
   */
  runnerCommands?(
    input: {
      readonly runId: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal?: AbortSignal
    } & RetainedExecutionRecoveryContext,
  ): Promise<readonly RunnerCommand[]>
  /**
   * The sessions the profile's runner started itself in the workspace, newest first, on a
   * connection that can continue one. Absent, or a refusal, means the connection cannot.
   */
  nativeSessions?(input: NativeSessionsInput): Promise<readonly NativeSessionSummary[]>
  /**
   * Release what the provider keeps between turns for a session that will get no more turns,
   * such as the runner process and executor slot a CLI Bridge holds for a native session.
   * `runId` names the session's last run, which has ended. A provider that keeps nothing between
   * turns has no close.
   */
  closeSession?(
    input: {
      readonly runId: string
      readonly providerSessionId: string
      readonly controlRef: AgentExactRunControlRef
      readonly signal?: AbortSignal
    } & RetainedExecutionRecoveryContext,
  ): Promise<void>
  respondInteraction?(input: {
    readonly command: InteractionResponseCommand
    readonly signal?: AbortSignal
    readonly recovery?: RetainedExecutionRecoveryContext
  }): Promise<ControlAcknowledgement>
  reconnect?(
    input: {
      readonly runId: string
      readonly after?: string
      readonly afterSequence?: number
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal: AbortSignal
      readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
      readonly dispatchLimitMs?: number
      /**
       * The run is already terminal from a streamed status and awaits only its final result.
       * A stream failure then falls back to the exact result instead of ending the replay.
       */
      readonly afterTerminalStatus?: boolean
    } & RetainedExecutionRecoveryContext,
  ): AsyncIterable<RuntimeEventEnvelope>
  nativeBoundary?(
    input: {
      readonly runId: string
      readonly sessionId: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal?: AbortSignal
    } & RetainedExecutionRecoveryContext,
  ): Promise<NativeContextBoundaryProof | null>
  environmentCapabilities?(): AgentEnvironmentCapabilities | Promise<AgentEnvironmentCapabilities>
  /**
   * Resolve a deferred provider so the fields below describe it.
   * Callers await this before judging a capability from those fields.
   */
  ready?(): Promise<void>
  /** Provider-owned context planning and fresh-session transfer, when supported. */
  readonly context?: ContextTransferExecutionPort | undefined
  /** Alias retained for adapters that name the capability after its operation. */
  readonly contextTransfer?: ContextTransferExecutionPort | undefined
  /** Retry-safe checkpoint, fork, lookup, and cleanup operations, when supported. */
  readonly workspaceBranching?: AgentWorkspaceBranching | undefined
  /** Provider-owned source lookup used to reconstruct branching after restart. */
  readonly workspaceBranchingProvider?: WorkspaceBranchingExecutionProvider | undefined
  /** External verifier required before Braid marks a confidential fork verified. */
  readonly confidentialAttestationVerifier?: ConfidentialAttestationVerifier | undefined
  /** Provider identity used when Braid builds a destination context plan. */
  readonly provider?: string | undefined
}

export const DEFAULT_RUN_CAPABILITIES: RunCapabilities = Object.freeze({
  streaming: { live: true, replay: false, detach: false, turnIdempotency: true },
  sessions: { continue: false, messages: false },
  controls: { cancel: true, steer: false, queue: true, status: false, recreate: false },
  events: { stableIdentity: false, sequence: true, cursor: false },
  usage: true,
})

export const UNKNOWN_RUN_CAPABILITIES: RunCapabilities = Object.freeze({
  streaming: { live: false, replay: false, detach: false, turnIdempotency: false },
  sessions: { continue: false, messages: false },
  controls: { cancel: false, steer: false, queue: false, status: false, recreate: false },
  events: { stableIdentity: false, sequence: false, cursor: false },
  usage: false,
})

/** Treat a published environment capability document as authoritative. */
/**
 * The runtime executes a response only when the environment document records
 * every acknowledgement, which is the same fact the runtime handle gates on.
 */
export function environmentSupportsInteractionResponse(
  environment: AgentEnvironmentCapabilities | undefined,
): boolean {
  return environment?.interactions?.responseIdempotency === true
}

export function supportsInteractionResponse(capabilities: RunCapabilities): boolean {
  return environmentSupportsInteractionResponse(capabilities.environment)
}

export function supportsNativeContinuation(capabilities: AgentEnvironmentCapabilities): boolean {
  return (
    capabilities.sessions.continue &&
    capabilities.nativeContinuation?.atomicBoundary === true &&
    capabilities.nativeContinuation.requestIdempotency === true &&
    capabilities.nativeContinuation.admissionControl === true
  )
}

/** A run can continue natively only when its environment proves safe replay and early control. */
export function runSupportsNativeContinuation(capabilities: RunCapabilities): boolean {
  return (
    capabilities.environment !== undefined && supportsNativeContinuation(capabilities.environment)
  )
}

export function capabilitiesFromEnvironment(
  capabilities: AgentEnvironmentCapabilities,
  cancellationSupported: boolean,
): RunCapabilities {
  return {
    // The provider may support replay or control methods that this port does
    // not expose. Only advertise the operations Braid can actually execute.
    streaming: {
      live: capabilities.streaming.live,
      replay: false,
      detach: false,
      turnIdempotency: capabilities.streaming.turnIdempotency,
    },
    sessions: {
      continue: capabilities.sessions.continue,
      messages: false,
    },
    controls: {
      cancel: cancellationSupported,
      steer: false,
      queue: false,
      status: false,
      recreate: false,
    },
    events: { stableIdentity: false, sequence: true, cursor: false },
    usage: capabilities.usage,
    environment: capabilities,
  }
}

export type NormalizedExecutionEvent = BraidRuntimeEvent | RuntimeEventEnvelope

export type { NativeContinuationRefusalStatus } from '../domain/native-continuation-refusal.js'

/** A provider explicitly refused to start this turn, so there is no run to reconnect to. */
export class RunStartRefusedError extends Error {}

/** The provider is there and cannot serve this runner yet, which says nothing about any run. */
export class ProviderNotReadyError extends Error {}

export const NATIVE_CONTINUATION_REFUSED = 'NATIVE_CONTINUATION_REFUSED'

/**
 * The provider refused to continue a native session before running anything, and it keeps that
 * answer: sending the same operation again returns the same refusal. `status` and the boundaries
 * are absent when the provider or runtime did not pass them on.
 */
export class NativeContinuationRefusedError extends Error {
  readonly code = NATIVE_CONTINUATION_REFUSED
  readonly status: NativeContinuationRefusalStatus | undefined
  readonly expectedBoundary: NativeContextBoundaryProof | undefined
  readonly actualBoundary: NativeContextBoundaryProof | undefined
  /**
   * The provider says it admits a continuation that names the boundary it observed, so the
   * session the runner moved on can be continued from there.
   */
  readonly continuesFromObservedBoundary: boolean
  readonly providerMessage: string | undefined

  constructor(input: {
    readonly status?: NativeContinuationRefusalStatus
    readonly providerMessage?: string
    readonly expectedBoundary?: NativeContextBoundaryProof
    readonly actualBoundary?: NativeContextBoundaryProof
    readonly continuesFromObservedBoundary?: boolean
  }) {
    const answer = input.status ?? 'without a status'
    super(
      input.providerMessage === undefined
        ? `native continuation refused ${answer}`
        : `native continuation refused ${answer}: ${input.providerMessage}`,
    )
    this.name = 'NativeContinuationRefusedError'
    this.status = input.status
    this.expectedBoundary = input.expectedBoundary
    this.actualBoundary = input.actualBoundary
    this.continuesFromObservedBoundary = input.continuesFromObservedBoundary === true
    this.providerMessage = input.providerMessage
  }
}

/**
 * The same refusal, marked when the provider admits a native continuation that names the boundary
 * it observed. Only a refusal that names that boundary can be continued from it; the provider is
 * asked only then, and an unanswered question counts as no.
 */
export async function withObservedBoundaryAdmission(
  refusal: NativeContinuationRefusedError,
  admitsObservedBoundary: (() => Promise<boolean>) | undefined,
): Promise<NativeContinuationRefusedError> {
  if (refusal.actualBoundary === undefined || admitsObservedBoundary === undefined) return refusal
  if (!(await admitsObservedBoundary().catch(() => false))) return refusal
  return new NativeContinuationRefusedError({
    ...(refusal.status === undefined ? {} : { status: refusal.status }),
    ...(refusal.providerMessage === undefined ? {} : { providerMessage: refusal.providerMessage }),
    ...(refusal.expectedBoundary === undefined
      ? {}
      : { expectedBoundary: refusal.expectedBoundary }),
    actualBoundary: refusal.actualBoundary,
    continuesFromObservedBoundary: true,
  })
}

export function isNativeContinuationRefusal(
  error: unknown,
): error is NativeContinuationRefusedError {
  return error instanceof NativeContinuationRefusedError
}
