import type { WorkspaceRequest } from '@tangle-network/agent-interface'
import type {
  AgentProfile,
  ConfidentialExecutionRequest,
  PortableContextPlan as CanonicalPortableContextPlan,
  HarnessType,
  PlacementInfo,
} from '@tangle-network/agent-interface'
export type { ConfidentialExecutionRequest } from '@tangle-network/agent-interface'
import type {
  BranchRecord,
  ConversationRecord,
  DraftRecord,
  GraphEdgeRecord,
  GraphNodeRecord,
  OperationKind,
  OperationRecord,
  ProfileSource,
  QueueRecord,
} from '../domain/entities.js'
import type { BraidEvent } from '../domain/events.js'
import type { PortableContextPlan } from '../domain/receipts.js'
import type { BraidState } from '../domain/state.js'
import type { ExecutionPort } from '../ports/execution.js'
import type { SendInput, SendReceipt } from './application-types.js'

export interface ConversationHost {
  state(): BraidState
  now(): string
  commit(event: BraidEvent): Promise<void>
  /** Exact profile selected for the next Runtime admission. */
  profile?: () => Readonly<AgentProfile>
  workspaceRequest?: () => Readonly<WorkspaceRequest> | undefined
  destroy?(input: { readonly conversationId: string; readonly operationId: string }): Promise<void>
  coordinate?<T>(
    input: { readonly operationId: string; readonly digest: string },
    action: () => Promise<T>,
  ): Promise<T>
  readonly execution?: ExecutionPort
  readonly send?: (input: SendInput) => SendReceipt
}

export interface CreateConversationInput {
  readonly operationId: string
  readonly title?: string
  readonly profileId?: string
  readonly connectionId?: string
  /**
   * A session the runner itself already holds, by the id the runner prints for it. The
   * conversation's first turn continues that session instead of starting an empty one.
   */
  readonly nativeSessionId?: string
}

export interface OpenConversationInput {
  readonly operationId: string
  readonly conversationId: string
  readonly branchId?: string
}

export interface UpdateConversationInput {
  readonly operationId: string
  readonly conversationId: string
}

export interface CreateBranchInput {
  readonly operationId: string
  readonly destinationBranchId?: string
  readonly conversationId?: string
  /** Exact destination connection; absent means inherit the source connection. */
  readonly connectionId?: string
  readonly branchId?: string
  readonly throughMessageId?: string
  readonly text?: string
  readonly runner?: string
  readonly model?: string
  readonly effort?: string
  readonly mode?: string
  /** Internal destination binding supplied after an external fork succeeds. */
  readonly environmentId?: string
  /** Internal profile binding supplied after a profile-changing handoff succeeds. */
  readonly profileSnapshotId?: string
}

/**
 * One destination AgentProfile resolved from the trusted profile catalog.
 *
 * Terminal and headless callers resolve a user's `profileRef` through
 * `ProfileActionService.resolveForFork`; the planner binds this exact value.
 */
export interface ForkDestinationProfile {
  /** The reference the user supplied. */
  readonly ref: string
  readonly profileId: string
  readonly name: string
  readonly source: ProfileSource
  readonly profile: Readonly<AgentProfile>
}

/** Present only on a plan that selects a destination AgentProfile. */
export interface ForkProfileSelection {
  readonly ref: string
  readonly profileId: string
  readonly name: string
  readonly source: ProfileSource
  /** Canonical digest of the selected profile before run overrides. */
  readonly digest: string
  readonly sourceName: string
  readonly sourceDigest: string
}

export interface SetRunOverridesInput {
  readonly operationId: string
  readonly conversationId?: string
  readonly branchId?: string
  readonly runner?: string
  readonly model?: string
  readonly effort?: string
  readonly mode?: string
  readonly clear?: boolean
}

export interface CloneConversationInput {
  readonly operationId: string
  readonly conversationId?: string
  readonly branchId?: string
  readonly title?: string
}

export interface PlanContextInput {
  readonly branchId?: string
  readonly throughMessageId?: string
  readonly destinationRunner?: HarnessType | string
}

export interface ForkPlanInput extends CreateBranchInput {
  readonly workspaceRequest?: Readonly<WorkspaceRequest>
  readonly kind?: 'conversation' | 'workspace' | 'cross-runner'
  readonly acceptedDigest?: string
  readonly destinationProvider?: string
  readonly placement?: PlacementInfo
  /** Confidential placement request. The provider must prove it separately. */
  readonly confidential?: ConfidentialExecutionRequest
  /** A different AgentProfile for the new branch; it always becomes a context handoff. */
  readonly destinationProfile?: ForkDestinationProfile
}

export interface WorkspaceForkCleanupInput {
  readonly operationId: string
  readonly checkpointId?: string
  readonly environmentId?: string
}

export interface WorkspaceForkCleanupResult {
  readonly checkpoint: 'deleted' | 'already_absent' | 'not_requested'
  readonly environment: 'deleted' | 'already_absent' | 'not_requested'
}

export interface ForkPlan {
  readonly kind: 'conversation' | 'workspace' | 'cross-runner'
  readonly operationId: string
  readonly sourceConversationId: string
  readonly sourceBranchId: string
  readonly throughMessageId?: string
  readonly destinationBranchId: string
  readonly context: PortableContextPlan
  readonly environment: 'shared' | 'new' | 'unavailable'
  readonly providerSession: 'new'
  readonly checkpoint: 'none' | 'required' | 'unavailable'
  readonly destinationProfile?: Readonly<AgentProfile>
  readonly destinationWorkspaceRequest?: Readonly<WorkspaceRequest>
  readonly portableContextPlan?: CanonicalPortableContextPlan
  readonly sourceRunId?: string
  readonly sourceEnvironmentId?: string
  readonly destinationEnvironmentId?: string
  readonly checkpointId?: string
  readonly placement?: PlacementInfo
  readonly confidential?: ConfidentialExecutionRequest
  readonly text?: string
  readonly destinationProvider?: string
  readonly destinationConnectionId?: string
  readonly destinationConnectionDigest?: string
  readonly profileSelection?: ForkProfileSelection
  readonly allowed: boolean
  readonly reason?: string
  readonly digest: string
}

export interface ConversationListQuery {
  readonly query?: string
  readonly workspace?: string
  readonly status?: 'active' | 'archived' | 'all'
}

export interface BuiltConversation {
  readonly conversation: ConversationRecord
  readonly branch: BranchRecord
  readonly draft: DraftRecord
  readonly queue: QueueRecord
  readonly graphNodes: readonly GraphNodeRecord[]
  readonly graphEdges: readonly GraphEdgeRecord[]
}

export interface OperationInput {
  readonly operationId: string
  readonly kind: OperationKind
  readonly request: Readonly<Record<string, unknown>>
  readonly target?: OperationRecord['target']
}
