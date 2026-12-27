import type {
  AgentExactRunControlRef,
  ChildTaskEvent,
  InteractionBinding,
  InteractionRequest,
} from '@tangle-network/agent-interface'
import type { AutomationRuleRecord } from './entities-runtime.js'
import type { Digest, InteractionId, OperationId } from './ids.js'
import type { NativeContinuationRefusalRecord } from './native-continuation-refusal.js'
import type {
  RetainedRunAdmissionRecord,
  RunAdmissionReceipt,
  RunCapabilities,
} from './run-contracts.js'
import type { RunnerCommand } from './runner-commands.js'
import type { RuntimeEventSummary } from './runtime-events.js'
import type { TurnAttachment } from './turn-input.js'

export interface MessagePartSource {
  readonly eventId?: string
  readonly sequence?: number
  readonly cursor?: string
  readonly occurredAt?: string
}

export type RuntimeMessagePartKind =
  | 'text'
  | 'reasoning'
  | 'tool-call'
  | 'tool-result'
  | 'artifact'
  | 'proposal'
  | 'warning'
  | 'error'
  | 'interaction'
  | 'system'
  | 'unknown'

export interface RuntimeMessagePart {
  /** Committed UTF-16 prefix. A rewritten prefix disables further append-only output. */
  readonly stableTextLength?: number
  readonly id: string
  readonly kind: RuntimeMessagePartKind
  readonly text?: string
  readonly status?: string
  readonly toolName?: string
  readonly callId?: string
  readonly input?: unknown
  readonly result?: unknown
  readonly error?: string
  readonly artifactId?: string
  readonly uri?: string
  readonly mimeType?: string
  readonly title?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly source?: MessagePartSource
}

export interface RuntimeMessageFields {
  readonly parts: readonly RuntimeMessagePart[]
  readonly partsTruncated?: boolean
}

export interface BraidInteraction {
  readonly request: InteractionRequest
  readonly responseBinding: InteractionBinding
  readonly runId: string
  readonly source: MessagePartSource
  /**
   * When Braid received or journaled the request. The response window starts here when the
   * provider sent no time of its own.
   */
  readonly receivedAt?: string
  readonly status: 'pending' | 'responding' | 'declined' | 'cancelled' | 'resolved' | 'unknown'
  readonly responseOperation?: {
    readonly operationId: OperationId
    readonly outcome: 'accepted' | 'declined' | 'cancelled' | 'unknown'
    /** The user-selected outcome remains bound while provider status is unknown. */
    readonly requestedOutcome?: 'accepted' | 'declined' | 'cancelled'
    readonly dataDigest?: Digest
    readonly containsSecret: boolean
    readonly automationRule?: AutomationRuleRecord
  }
}

export interface BraidActivity {
  readonly id: string
  readonly runId: string
  readonly type: string
  readonly label: string
  readonly detail?: string
  readonly source?: MessagePartSource
}

export interface QueuedInput {
  readonly operationId: string
  readonly runId: string
  /** The continuation scope remains stable if the user switches branches. */
  readonly conversationId?: string
  readonly branchId?: string
  readonly text: string
  readonly attachments?: readonly TurnAttachment[]
  readonly position: number
}

/** What still holds a run open once its model's turn has ended. */
export interface BackgroundWait {
  /** The tool whose call left the work behind, as the provider names it. */
  readonly toolName: string
  readonly since: string
}

export interface RuntimeRunFields {
  /** Observed harness children belong to this run, not to Runtime's worker namespace. */
  readonly nativeChildren?: {
    readonly children: readonly ChildTaskEvent[]
    readonly appliedEventIds: readonly string[]
    readonly truncated: boolean
  }
  /** Present while only work the runner left in the background holds this run open. */
  readonly backgroundWait?: BackgroundWait
  /** Slash commands the runner advertised for this run's provider session when the run ended. */
  readonly runnerCommands?: readonly RunnerCommand[]
  readonly receipt: RunAdmissionReceipt
  readonly capabilities: RunCapabilities
  readonly controlRef?: AgentExactRunControlRef
  readonly retainedAdmission?: RetainedRunAdmissionRecord
  readonly reasoningTokens?: number
  readonly terminalReason?: string
  /** Kept from the terminal event of a run whose native continuation the provider refused. */
  readonly nativeContinuationRefusal?: NativeContinuationRefusalRecord
  readonly lastCursor?: string
  readonly lastProviderSequence: number
  readonly eventCount: number
  readonly contentBytes?: number
  readonly contentTruncated?: boolean
  readonly missingSequence?: { readonly from: number; readonly to: number }
  readonly interactions: readonly BraidInteraction[]
  readonly activity: readonly BraidActivity[]
  readonly eventDetails: readonly RuntimeEventSummary[]
  /**
   * Durable pending identities remain complete when the visible interaction
   * history is bounded and older records are evicted.
   */
  readonly pendingInteractionIds?: readonly InteractionId[]
  readonly activityTruncated?: boolean
  readonly eventDetailsTruncated?: boolean
  readonly interactionsTruncated?: boolean
}

export const LEGACY_RUN_CAPABILITIES: RunCapabilities = Object.freeze({
  streaming: { live: true, replay: false, detach: false, turnIdempotency: true },
  sessions: { continue: false, messages: false },
  controls: { cancel: true, steer: false, queue: true, status: false, recreate: false },
  events: { stableIdentity: false, sequence: true, cursor: false },
  usage: true,
})
