import type {
  AgentProfile,
  PortableContextPlan as CanonicalPortableContextPlan,
  ContextTransferReceipt as PortableContextTransferReceipt,
  ContextTransferRequest as PortableContextTransferRequest,
} from '@tangle-network/agent-interface'
import type { BraidControlKind, BraidEventEnvelope } from '../domain/events.js'
import type {
  ContextTransferReceipt,
  NativeContextBoundaryProof,
  PortableContextPlan,
  RunAdmissionReceipt,
} from '../domain/receipts.js'
import type { BraidState, RunStatus } from '../domain/state.js'
import type { TurnAttachment } from '../domain/turn-input.js'
import type { ControlAcknowledgement } from '../ports/execution.js'
import type { WorkspaceRequest } from './workspace-request.js'

export type AppSubscriber = (state: BraidState, envelope: BraidEventEnvelope) => void

export interface SendInput {
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  readonly operationId: string
  readonly text: string
  /** Files and images sent with the text, as canonical input parts. */
  readonly attachments?: readonly TurnAttachment[]
  /** One-run execution mode override. It does not mutate the branch selection. */
  readonly mode?: string
  readonly conversationId?: string
  readonly branchId?: string
  readonly sessionId?: string
  /** Accepted non-secret destination revision, checked before choosing an adapter. */
  readonly expectedConnectionDigest?: string
  readonly contextPlan?: PortableContextPlan
  readonly contextTransfer?: ContextTransferReceipt
  /** Canonical context plan used by a provider-owned fresh session. */
  readonly portableContextPlan?: CanonicalPortableContextPlan
  /** Canonical request and receipt are kept separate from Braid's compact receipt. */
  readonly portableContextTransferRequest?: PortableContextTransferRequest
  readonly portableContextTransferReceipt?: PortableContextTransferReceipt
  readonly nativeContextBoundaryProof?: NativeContextBoundaryProof
}

/**
 * The private execution payload captured before a run can cross an async
 * boundary.  Its profile and all caller-owned nested values are independent
 * frozen copies; the durable receipt is intentionally a separate redacted
 * audit record.
 */
export interface RunExecutionSnapshot {
  readonly operationId: string
  readonly text: string
  readonly attachments?: readonly TurnAttachment[]
  readonly conversationId: string
  readonly branchId: string
  readonly profile: Readonly<AgentProfile>
  readonly mode?: string
  readonly connectionId?: string
  /** Provider-neutral remote workspace request. Separate from local workspaceRoot. */
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  readonly workspaceRoot?: string
  readonly sessionId?: string
  /** Accepted non-secret destination revision, checked before choosing an adapter. */
  readonly expectedConnectionDigest?: string
  /** Distinguishes the private linear continuation from caller-supplied reuse. */
  readonly sessionSource?: 'caller' | 'continuation'
  readonly contextPlan?: PortableContextPlan
  readonly contextTransfer?: ContextTransferReceipt
  readonly portableContextPlan?: CanonicalPortableContextPlan
  readonly portableContextTransferRequest?: PortableContextTransferRequest
  readonly portableContextTransferReceipt?: PortableContextTransferReceipt
  readonly nativeContextBoundaryProof?: NativeContextBoundaryProof
  /** The runner's own session this turn's provider session resumes. */
  readonly nativeSessionId?: string
}

export interface SendReceipt {
  readonly operationId: string
  readonly runId: string
  readonly revision: number
  readonly replayed: boolean
  readonly admission: RunAdmissionReceipt
  /** Resolves when admission and run.requested are durably committed. */
  readonly admissionReady?: Promise<void>
  readonly completion: Promise<BraidState>
}

export interface QueueReceipt {
  readonly operationId: string
  readonly runId: string
  readonly position: number
  readonly revision: number
  readonly completion?: Promise<void>
}

export interface ControlReceipt {
  readonly notice?: string
  readonly operationId: string
  readonly runId: string
  readonly control: BraidControlKind
  readonly replayed: boolean
  readonly acknowledgement: ControlAcknowledgement
  readonly status: RunStatus
  readonly completion: Promise<BraidState>
}

export interface ShutdownReceipt {
  readonly operationId: string
  readonly revision: number
  readonly replayed: boolean
  readonly outcome?: 'idle' | 'detached' | 'cancelled' | 'waiting'
  readonly runId?: string
  readonly state?: BraidState
  readonly completion: Promise<BraidState>
}

export interface ShutdownRecord {
  readonly digest: string
  readonly completion: Promise<BraidState>
}

export interface OperationRecord {
  /** Private, immutable request; never part of the durable/redacted ledger projection. */
  readonly request?: RunExecutionSnapshot
  readonly digest: string
  readonly runId: string
  readonly admission: RunAdmissionReceipt
  completion: Promise<unknown>
}

export interface ControlOperationRecord {
  /** Present only after reopening a stop reason that had no storage-owned comparison key. */
  readonly replayNotice?: string
  readonly reasonFingerprint?: string
  readonly digest: string
  readonly runId: string
  readonly control: BraidControlKind
  readonly completion: Promise<BraidState>
  readonly acknowledgement: Promise<ControlAcknowledgement>
  /** Resolves after the bounded foreground result has been durably recorded. */
  readonly lateSettlementReady?: Promise<void>
  /** Coalesces duplicate late provider callbacks for one operation. */
  readonly lateSettlement?: Promise<void>
  readonly providerSessionId?: string
  readonly reason?: string
  /** The exact text of a steer this process took; a restored record has none. */
  readonly text?: string
  readonly cursor?: string
}

export interface InteractionReceipt {
  readonly operationId: string
  readonly runId: string
  readonly interactionId: string
  readonly replayed: boolean
  readonly acknowledgement: ControlAcknowledgement
  readonly completion: Promise<BraidState>
}
