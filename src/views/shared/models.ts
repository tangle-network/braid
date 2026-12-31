import type { AgentExactRunControlRef } from '@tangle-network/agent-interface'
import type { ForkPlan } from '../../app/conversation-types.js'

export type ViewStatus =
  | 'empty'
  | 'loading'
  | 'ready'
  | 'starting'
  | 'pending'
  | 'streaming'
  | 'running'
  | 'waiting'
  | 'detached'
  | 'reconnecting'
  | 'cancelling'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'expired'
  | 'unknown'
  | 'storage-failure'

export type MessageViewStatus =
  | 'complete'
  | 'streaming'
  | 'failed'
  | 'cancelled'
  | 'aborted'
  | 'blocked'
  | 'expired'
  | 'unknown'
  | 'incomplete'
  /** Retention or a destroyed content key removed the stored text. */
  | 'redacted'

export type TranscriptPartKind =
  | 'text'
  | 'reasoning'
  | 'tool'
  | 'result'
  | 'artifact'
  | 'warning'
  | 'error'
  | 'analysis'
  | 'system'
  | 'unknown'

export interface TranscriptPartView {
  readonly id: string
  readonly kind: TranscriptPartKind
  readonly text: string
  readonly status?: 'queued' | 'running' | 'complete' | 'failed' | 'cancelled' | 'unknown'
  readonly collapsed?: boolean
  readonly subject?: SubjectView
  readonly durationMs?: number
  readonly sourceEventId?: string
  readonly toolName?: string
  readonly callId?: string
  readonly input?: unknown
  readonly result?: unknown
  readonly error?: string
  readonly artifactId?: string
  readonly uri?: string
  readonly mimeType?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly truncated?: boolean
  /** A message the person sent into the run while it was open, at the point it was taken. */
  readonly sentByUser?: true
}

/** One child task a provider reported for a turn's run. Read only: the runner owns it. */
export interface ChildTaskView {
  /** The provider's child identifier, local to the run that reported it. */
  readonly id: string
  readonly title: string
  readonly status: 'started' | 'running' | 'completed' | 'failed' | 'cancelled'
  /** 1 under the turn itself, deeper under another child, 0 when the reported parent is unknown. */
  readonly depth: number
  readonly runner?: string
  readonly model?: string
}

export interface MessageView {
  readonly id: string
  readonly role: 'user' | 'assistant' | 'system'
  readonly text: string
  readonly status: MessageViewStatus
  readonly runId?: string
  readonly parts: readonly TranscriptPartView[]
  readonly partsTruncated?: boolean
  /** Why the run failed or ended unverified, or that the provider gave no cause. */
  readonly outcome?: string
  /** Names the agent this turn's run continued on after a runner or model switch. */
  readonly continuedOn?: string
  /** Review findings sent into this conversation about this turn's run. */
  readonly reviewFindings?: readonly string[]
  /** Child tasks the provider reported for this turn's run, each parent before its children. */
  readonly childTasks?: readonly ChildTaskView[]
  /**
   * A user turn that carried sent review findings: the findings and what the person typed.
   * `text` stays the exact message the agent received.
   */
  readonly sentFindings?: { readonly findings: readonly string[]; readonly typed: string }
}

export interface UsageView {
  readonly input?: number
  readonly output?: number
  readonly reasoning?: number
  readonly tokenStatus?: 'complete' | 'observed-floor' | 'unknown'
  readonly costUsd?: number
  readonly estimatedCostUsd?: number
  readonly costStatus?: 'reported' | 'estimated' | 'observed-floor' | 'unknown'
  readonly promptCache?: Readonly<Record<string, number>>
  readonly llmCalls?: number
  readonly llmLatencyMs?: number
  readonly model?: string
  readonly elapsedMs?: number
}

/** One cost as a person reads it: the amount with its kind, and what that kind means. */
export interface CostWording {
  /** `$0.42` reported, `~$0.42 est.` estimated, `≥$0.42` a floor. */
  readonly label: string
  /** Absent for a cost the provider reported in full. */
  readonly note?: string
  /** A few words of the note for a status row. */
  readonly shortNote?: string
}

export type UsageMeasurementStatus = 'complete' | 'partial' | 'unknown'

export interface UsageTotalsView extends UsageView {
  readonly sourceCount: number
  readonly unknownTokenSources: number
  readonly unknownCostSources: number
  readonly callStatus?: UsageMeasurementStatus
  readonly latencyStatus?: UsageMeasurementStatus
  readonly unknownCallSources?: number
  readonly unknownLatencySources?: number
}

export interface SessionUsageView {
  /** Direct Braid turns in the selected conversation. */
  readonly turns: UsageTotalsView
  /** /ask, /analyze, and /compare work in the selected conversation. */
  readonly analyses: UsageTotalsView
  /** Runtime-owned worker trees explicitly bound to those turns. */
  readonly delegated: UsageTotalsView
  /** Separate totals prevent double counting until Runtime exports shared call identities. */
  readonly attribution: 'complete' | 'separate-totals'
  /** The cost of the direct turns as every reader words it; absent when none is known. */
  readonly cost?: CostWording
}

export interface EnvironmentView {
  readonly id: string
  readonly connectionId: string
  readonly kind?: 'local-process' | 'remote-service' | 'sandbox'
  readonly provider: string
  readonly providerEnvironmentId?: string
  readonly lifecycle: string
  readonly lifecycleMode?: 'request' | 'ephemeral' | 'retained'
  readonly cleanup?: 'delete-after-turn' | 'explicit' | 'not-applicable'
  readonly continuity?: 'session' | 'unavailable' | 'not-applicable'
  readonly location?: 'local' | 'remote' | 'unknown'
  readonly runtimeEndpointHost?: string
  readonly machineId?: string
  readonly requestedRegion?: string
  readonly verifiedRegion?: string
  readonly storagePersistence?: 'ephemeral-home' | 'persistent-home' | 'unknown'
  readonly requestedResources?: {
    readonly cpuCores?: number
    readonly memoryMB?: number
    readonly diskGB?: number
    readonly accelerator?: {
      readonly kind: string
      readonly count: number
      readonly memoryMB?: number
    }
  }
  readonly resourceSample?: {
    readonly cgroupVersion: number
    readonly memoryCurrentMb: number
    readonly memoryPeakMb?: number
    readonly memoryLimitMb?: number
    readonly cpuUsageUsec: number
    readonly sampledAt: string
  }
  readonly gpu?: {
    readonly provider: string
    readonly instanceType?: string
    readonly region?: string
    readonly accelerator: string
    readonly count: number
    readonly status: string
    readonly customerPricePerHourUsd?: number
    readonly estimatedCustomerCostUsd?: number
    readonly billedSeconds?: number
    readonly billedCustomerCostUsd?: number
  }
  readonly accountUsage?: {
    readonly completeness: string
    readonly customerId?: string
    readonly billingOwnerId?: string
    readonly computeMinutes?: number
    readonly gpuSeconds?: number
    readonly gpuCostUsd?: number
    readonly activeSandboxes?: number
    readonly totalSandboxes?: number
    readonly creditsAvailableUsd?: number
    readonly creditsUsedUsd?: number
    readonly monthlyBalanceUsd?: number
    readonly plan?: string
    readonly subscriptionStatus?: string
    readonly maximumConcurrentSandboxes?: number
    readonly maximumCpuCores?: number
    readonly maximumRamGB?: number
    readonly maximumStorageGB?: number
    readonly usagePeriodStart?: string
    readonly usagePeriodEnd?: string
    readonly subscriptionPeriodEnd?: string
    readonly sampledAt: string
  }
  readonly unavailableTelemetry: readonly string[]
  readonly createdAt: string
  readonly startedAt?: string
  readonly lastActivityAt?: string
  readonly expiresAt?: string
  readonly updatedAt: string
}

export interface RunView {
  readonly id: string
  readonly turnId?: string
  readonly conversationId?: string
  readonly branchId?: string
  readonly status: ViewStatus
  readonly operationId?: string
  readonly profileName?: string
  readonly profileDigest?: string
  readonly model?: string
  readonly effort?: string
  readonly maxVisibleOutputTokens?: number
  readonly maxReasoningTokens?: number
  readonly maxTotalOutputTokens?: number
  readonly usage?: UsageView
  readonly error?: string
  readonly outcomeDetail?: string
  readonly cursor?: string
  readonly providerSessionId?: string
  readonly harnessSessionId?: string
  readonly requestedSessionId?: string
  readonly environmentId?: string
  readonly runner?: string
  readonly provider?: string
  readonly connection?: string
  readonly connectionId?: string
  readonly completeness:
    | 'complete'
    | 'incomplete'
    | 'missing-history'
    | 'unknown'
    | 'failed'
    | 'streaming'
    | 'unavailable'
  readonly contentBytes?: number
  readonly contentTruncated?: boolean
  readonly activityTruncated?: boolean
  readonly eventDetailsTruncated?: boolean
  readonly interactionsTruncated?: boolean
}

/** What one running conversation needs from its user: its most pressing active run. */
export interface ConversationAttentionView {
  readonly state: 'waiting' | 'working' | 'detached'
  /** Why a waiting run waits; `input` is a runner at its own prompt. */
  readonly need?: 'permission' | 'question' | 'plan' | 'input'
  /** The pending interaction `need` speaks of; a runner at its own prompt has none. */
  readonly interactionId?: string
  /** An answer the run waits for is secret; only its own prompt may take it. */
  readonly secret?: true
  readonly runId: string
  readonly branchId: string
  /** The runner's own terminal owns the run; /attach opens it. */
  readonly terminal: boolean
}

/** The state of every active run, for readers that show more than the open conversation. */
export interface AttentionView {
  readonly waiting: number
  readonly working: number
  readonly detached: number
  readonly runs: readonly (ConversationAttentionView & { readonly conversationId: string })[]
}

/** One message that waits behind a run. */
export interface QueuedInputView {
  readonly operationId: string
  readonly runId: string
  readonly text: string
  readonly position: number
  readonly status: 'queued' | 'blocked' | 'unknown'
  /** Why it still waits, when the run is not simply at work. */
  readonly reason?: string
}

export interface WorkStripItemView {
  readonly id: string
  readonly runId: string
  readonly conversationId: string
  readonly branchId: string
  readonly label: string
  readonly state: ViewStatus | 'queued'
  readonly runner?: string
  readonly model?: string
  readonly interactionCount: number
  readonly focused: boolean
  readonly queueOperationId?: string
  readonly actions: Readonly<{
    readonly switch: boolean
    readonly ask: boolean
    readonly steer: boolean
    readonly cancel: boolean
  }>
}

export interface SubjectView {
  readonly type: string
  readonly title: string
  readonly target?: string
  readonly detail?: string
  readonly preview?: readonly string[]
  readonly trustedWorkspace?: 'inside' | 'outside' | 'unknown'
}

export type InteractionOutcome =
  | 'once'
  | 'session'
  | 'persistent'
  | 'accept'
  | 'revise'
  | 'reject'
  | 'deny'
  | 'cancel'

export type AnswerSpecView =
  | {
      readonly kind: 'text'
      readonly required: boolean
      readonly secret: boolean
      readonly maxLength?: number
    }
  | {
      readonly kind: 'number'
      readonly required: boolean
      readonly minimum?: number
      readonly maximum?: number
    }
  | {
      readonly kind: 'boolean'
      readonly required: boolean
      readonly defaultValue?: boolean
    }
  | {
      readonly kind: 'select'
      readonly required: boolean
      readonly options: readonly { readonly value: string; readonly label: string }[]
    }
  | {
      readonly kind: 'secret'
      readonly required: boolean
    }
  | {
      readonly kind: 'unknown'
      readonly label: string
      readonly safeToCancel: boolean
    }
  | {
      readonly kind: 'form'
      readonly fields: readonly {
        readonly name: string
        readonly label: string
        readonly type: 'text' | 'number' | 'boolean' | 'select' | 'secret'
        readonly required: boolean
        readonly options?: readonly { readonly value: string; readonly label: string }[]
        readonly minimum?: number
        readonly maximum?: number
      }[]
    }

export interface InteractionView {
  readonly runId: string
  readonly interactionId: string
  readonly profileName?: string
  readonly runner?: string
  readonly kind: string
  readonly prompt: string
  readonly subject?: SubjectView
  readonly answerSpec: AnswerSpecView
  readonly allowedOutcomes: readonly InteractionOutcome[]
  readonly responseScopes: readonly import('../../domain/entities-interactions.js').AutomationRuleScope[]
  readonly remainingMs?: number
  readonly queuePosition: number
  readonly queueTotal: number
  readonly secret: boolean
  readonly providerSession?: string
}

export interface CapabilityView {
  readonly available: boolean
  readonly reason?: string
  readonly source: 'provider' | 'runtime' | 'application' | 'local'
}

export type CapabilityMap = Readonly<Record<string, CapabilityView>>

export interface SelectorView {
  readonly id: string
  readonly title: string
  readonly query: string
  readonly loading: boolean
  readonly stale: boolean
  readonly items: readonly {
    readonly id: string
    readonly label: string
    readonly description?: string
    readonly unavailableReason?: string
  }[]
  readonly selectedId?: string
  readonly emptyMessage: string
}

export interface ActivityItemView {
  readonly id: string
  readonly kind:
    | 'run'
    | 'tool'
    | 'supervisor'
    | 'worker'
    | 'native-child'
    | 'interaction'
    | 'analysis'
    | 'environment'
    | 'system'
  readonly title: string
  readonly status: ViewStatus | 'complete'
  readonly detail?: string
  readonly elapsedMs?: number
  readonly startedAt?: string
  readonly occurredAt?: string
  readonly sourceEventId?: string
  readonly runId?: string
  readonly entityType?: GraphNodeType
  readonly entityId?: string
  readonly parentId?: string
  readonly depth?: number
  readonly supervisorId?: string
  readonly analysisReview?: AnalysisReviewView
}

/** What the review screen shows of one analysis; ids, digests and timings stay in its receipt. */
export interface AnalysisReviewView {
  readonly question?: string
  readonly recipe?: string
  readonly runner?: string
  readonly model?: string
  /** The missing range when the reviewed run's history was incomplete. */
  readonly sourceIncomplete?: string
  readonly citationCheckFailed: boolean
  readonly error?: string
  readonly findings: readonly AnalysisReviewFindingView[]
}

export interface AnalysisReviewFindingView {
  readonly id: string
  readonly title: string
  readonly quoted: boolean
  /** Set only when it is not "info". */
  readonly severity?: string
  /** What the first citation points to, such as "Edit src/slugify.js", or its quote. */
  readonly citation?: string
  readonly sent: boolean
}

export type GraphNodeType =
  | 'conversation'
  | 'branch'
  | 'turn'
  | 'run'
  | 'analysis'
  | 'environment'
  | 'checkpoint'
  | 'supervisor'
  | 'worker'

export interface GraphNodeView {
  readonly id: string
  readonly type: GraphNodeType
  readonly title: string
  readonly status: ViewStatus | 'complete'
  readonly depth: number
  readonly edgeLabel?: string
  readonly parentIds?: readonly string[]
  readonly runner?: string
  readonly elapsedMs?: number
  readonly startedAt?: string
  readonly costUsd?: number
  /** Where a branch continues another: that branch's label and the turn it starts after. */
  readonly forkedFrom?: { readonly branch: string; readonly turn?: string }
}

export interface DetailsView {
  readonly title: string
  readonly fields: readonly { readonly label: string; readonly value: string }[]
  readonly sourceEventId?: string
}

export interface EntityDetailView {
  readonly entityType: GraphNodeType
  readonly entityId: string
  readonly title: string
  readonly status: string
  readonly lines: readonly string[]
  readonly runtimeReadOnly?: true
  readonly analysisFindingCount?: number
  readonly analysisQuotedFindingCount?: number
  readonly analysisCitationSupport?: 'passed' | 'failed' | 'unavailable'
  readonly analysisExecution?: AnalysisExecutionView
}

export interface ProfileEditorView {
  readonly source: string
  readonly digest: string
  readonly readOnly: boolean
  readonly validation: 'valid' | 'warning' | 'invalid' | 'unknown'
  readonly fields: readonly {
    readonly path: string
    readonly value: string
    readonly secret: boolean
  }[]
  readonly error?: string
}

export interface ConnectionSetupView {
  readonly kind: 'cli-bridge' | 'tangle-inference' | 'tangle-sandbox'
  readonly fields: readonly {
    readonly label: string
    readonly value: string
    readonly secret: boolean
  }[]
  readonly health:
    | 'unknown'
    | 'checking'
    | 'healthy'
    | 'unauthorized'
    | 'unreachable'
    | 'incompatible'
    | 'rate-limited'
  readonly capabilities: readonly string[]
  readonly error?: string
}

export interface AnalysisFindingView {
  readonly id: string
  readonly title: string
  readonly severity?: string
  readonly confidence?: string
  readonly citationIds: readonly string[]
}

export interface AnalysisModelCallView {
  readonly sequence: number
  readonly provider?: string
  readonly model: string
  readonly reportedModel?: string
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly tokensKnown: boolean
  readonly costUsd?: number
  readonly costStatus: 'observed' | 'estimated' | 'unknown'
  readonly latencyMs?: number
  readonly outcome: 'succeeded' | 'failed'
}

export interface AnalysisExecutionView {
  readonly configuredModel?: string
  readonly runner?: string
  readonly observedModels: readonly string[]
  readonly modelCalls?: readonly AnalysisModelCallView[]
  readonly wallTimeMs?: number
}

export interface AnalysisAnalystProgressView {
  readonly id: string
  readonly status: 'pending' | 'running' | 'completed' | 'skipped' | 'failed'
  readonly findingsCount?: number
  readonly latencyMs?: number
  readonly detail?: string
}

export interface AnalysisView {
  readonly source: string
  readonly question?: string
  readonly analyst: string
  readonly recipe: string
  readonly budget?: string
  readonly status: ViewStatus
  readonly analysts?: readonly AnalysisAnalystProgressView[]
  readonly findings: readonly AnalysisFindingView[]
  readonly citations: readonly {
    readonly id: string
    readonly eventId: string
    readonly text: string
  }[]
  readonly citationSupport: {
    readonly status: 'passed' | 'failed' | 'unavailable'
    readonly quotedFindings: number
  }
  readonly execution?: AnalysisExecutionView
  readonly footer: readonly { readonly label: string; readonly value: string }[]
  readonly error?: string
}

export interface ComparisonArmView {
  readonly label: 'baseline' | 'candidate'
  readonly runId: string
  readonly sourceDigest: string
  readonly outcome: string
  readonly cost: string
  readonly costProvenance: string
}

export interface ComparisonFieldView {
  readonly name: string
  readonly baseline: string
  readonly candidate: string
  readonly asymmetry: 'none' | 'baseline-only' | 'candidate-only' | 'both-missing'
}

export interface ComparisonView {
  readonly baseline: ComparisonArmView
  readonly candidate: ComparisonArmView
  readonly pairCount: number
  readonly unpairedBaseline: number
  readonly unpairedCandidate: number
  readonly sampleLimit: string
  readonly fields: readonly ComparisonFieldView[]
  readonly pairedFacts: readonly { readonly label: string; readonly value: string }[]
  readonly semantic: { readonly status: string; readonly reason: string }
  readonly replayed: boolean
}

export interface ForkPreviewView {
  readonly plan?: Readonly<ForkPlan>
  readonly source: string
  readonly destination: string
  /** What the preview shows for the source: the branch label, such as "main". */
  readonly sourceLabel?: string
  /** What the preview shows for the new branch, such as "branch 2". */
  readonly destinationLabel?: string
  /**
   * The decision in plain lines, such as "Keeps the 2 messages so far"; never an id.
   * `fields` keep the full plan, which the preview shows as its details.
   */
  readonly summary?: readonly string[]
  readonly kind: 'conversation' | 'workspace' | 'cross-runner'
  /** Exact retry-safe identity consumed by the controller, never rendered as decision copy. */
  readonly execution?: {
    readonly operationId: string
    readonly planDigest: string
    readonly params?: Readonly<Record<string, unknown>>
  }
  readonly fields: readonly {
    readonly label: string
    readonly source: string
    readonly destination: string
  }[]
  readonly allowed: boolean
  readonly unavailableReason?: string
}

export interface HelpView {
  readonly query: string
  readonly concepts: readonly { readonly title: string; readonly text: string }[]
}

export interface RunnerCommandView {
  readonly name: string
  readonly description?: string
  readonly argumentHint?: string
  readonly source?: string
}

export interface BraidViewModel {
  readonly revision: number
  readonly workspace: string | null
  readonly profileName: string
  readonly profileDigest?: string
  readonly runner: string
  readonly model: string
  readonly effort?: string
  readonly runOverrides?: {
    readonly runner?: string
    readonly model?: string
    readonly effort?: string
    readonly mode?: string
  }
  readonly maxVisibleOutputTokens?: number
  readonly maxReasoningTokens?: number
  readonly maxTotalOutputTokens?: number
  readonly connection: string
  readonly conversationId: string
  readonly conversationTitle: string
  readonly conversations: readonly {
    readonly id: string
    readonly title: string
    readonly branchId: string
    readonly archived: boolean
    readonly active: boolean
    readonly updatedAt: string
    /** Present while a run is active in the conversation. */
    readonly attention?: ConversationAttentionView
  }[]
  /** Every active run's state across all conversations; absent when nothing runs. */
  readonly attention?: AttentionView
  readonly branch: string
  /** The branch's name for people: "main", "branch 2", and so on. Never an id. */
  readonly branchLabel?: string
  readonly status: ViewStatus
  readonly statusText: string
  readonly elapsedMs?: number
  readonly queueCount: number
  readonly messages: readonly MessageView[]
  readonly hiddenMessageCount: number
  readonly runs: readonly RunView[]
  readonly sessionUsage: SessionUsageView
  readonly environments: readonly EnvironmentView[]
  readonly activeRunId?: string
  readonly focusedRunId?: string
  /** Present only when multiple runs or queued continuations need attention. */
  readonly workStrip?: readonly WorkStripItemView[]
  readonly interactions: readonly InteractionView[]
  readonly activity: readonly ActivityItemView[]
  readonly graph: readonly GraphNodeView[]
  readonly graphQuery?: string
  readonly hiddenGraphNodeCount?: number
  readonly entityDetails?: readonly EntityDetailView[]
  readonly details?: DetailsView
  readonly profileEditor?: ProfileEditorView
  readonly connectionSetup?: ConnectionSetupView
  readonly analysis?: AnalysisView
  readonly forkPreview?: ForkPreviewView
  readonly help?: HelpView
  readonly capabilities: CapabilityMap
  readonly draft: string
  readonly queue?: readonly QueuedInputView[]
  /**
   * Slash commands the runner advertises for this conversation's provider session, by name
   * without the slash. Sending `/name` runs one; an empty list means the runner reported none.
   */
  readonly runnerCommands?: readonly RunnerCommandView[]
  readonly storageFailure?: string
  readonly cleanupUncertain?: string
  readonly notice?: string
  readonly selectedSurface:
    | 'transcript'
    | 'activity'
    | 'graph'
    | 'details'
    | 'fork'
    | 'help'
    | 'settings'
  readonly appearance: {
    readonly color: 'truecolor' | '256' | '16' | 'none'
    readonly highContrast: boolean
    readonly reducedMotion: boolean
  }
}

export interface HeadlessState {
  readonly schemaVersion: number
  readonly revision: number
  readonly sequence: number
  readonly workspace: string | null
  readonly conversationId: string
  readonly branchId: string
  readonly conversations: readonly {
    readonly id: string
    readonly title: string
    readonly branchId: string
    readonly archived: boolean
    readonly updatedAt: string
    /** Present while a run is active in the conversation. */
    readonly attention?: ConversationAttentionView
  }[]
  /** Every active run's state across all conversations; absent when nothing runs. */
  readonly attention?: AttentionView
  readonly profile: Readonly<Record<string, unknown>>
  readonly runConfiguration: {
    readonly profileName: string
    readonly runner: string
    readonly model: string
    readonly effort?: string
    readonly mode?: string
    readonly connectionId?: string
    readonly overrides: {
      readonly runner?: string
      readonly model?: string
      readonly effort?: string
      readonly mode?: string
    }
  }
  readonly draft: string
  readonly messages: readonly {
    readonly id: string
    readonly role: string
    readonly text: string
    readonly status: string
    readonly runId?: string
    readonly parts: readonly TranscriptPartView[]
    readonly partsTruncated?: boolean
    readonly outcome?: string
  }[]
  readonly runs: readonly {
    readonly id: string
    readonly turnId: string
    readonly operationId: string
    readonly status: string
    readonly startedAt: string
    readonly updatedAt: string
    readonly terminalAt?: string
    readonly durationMs?: number
    readonly inputTokens: number
    readonly outputTokens: number
    readonly tokensKnown: boolean
    readonly usdKnown: boolean
    readonly tokenStatus: NonNullable<UsageView['tokenStatus']>
    readonly reasoningTokens?: number
    readonly costUsd?: number
    readonly estimatedCostUsd?: number
    readonly costStatus: NonNullable<UsageView['costStatus']>
    /** The run's cost as the terminal words it, such as `~$0.42 est.`. */
    readonly costLabel?: string
    /** What the label's kind means, when it is not a provider's bill. */
    readonly costNote?: string
    readonly promptCache?: Readonly<Record<string, number>>
    readonly llmCalls?: number
    readonly llmLatencyMs?: number
    readonly model?: string
    readonly provider?: string
    readonly runner?: string
    readonly connectionId?: string
    readonly requestedSessionId?: string
    readonly error?: string
    readonly outcomeDetail?: string
    readonly completeness: RunView['completeness']
    readonly providerSessionId?: string
    readonly harnessSessionId?: string
    readonly environmentId?: string
    readonly controlRef?: AgentExactRunControlRef
    readonly materializationDigest?: string
    readonly cursor?: string
    readonly cursorCommittedSequence?: number
    readonly contentBytes?: number
    readonly contentTruncated?: boolean
    readonly activityTruncated?: boolean
    readonly eventDetailsTruncated?: boolean
    readonly interactionsTruncated?: boolean
  }[]
  readonly sessionUsage: SessionUsageView
  readonly environments: readonly EnvironmentView[]
  readonly interactions: readonly (InteractionView & {
    /** Bounded public request details remain available after event replay advances. */
    readonly request?: Readonly<Record<string, unknown>>
  })[]
  readonly queue: readonly QueuedInputView[]
  /** Slash commands the runner advertises for this conversation's provider session. */
  readonly runnerCommands: readonly RunnerCommandView[]
  readonly activeRunId: string | null
  readonly focusedRunId?: string | null
  readonly activeRuns?: readonly {
    readonly runId: string
    readonly conversationId: string
    readonly branchId: string
  }[]
  readonly lastError: string | null
  readonly storageFailure?: string
  readonly cleanupUncertain?: string
}

export interface HeadlessSummary {
  readonly schemaVersion: number
  readonly revision: number
  readonly sequence: number
  readonly workspace: string | null
  readonly conversationId: string
  readonly branchId: string
  readonly profileName: string
  readonly status: ViewStatus
  readonly messageCount: number
  readonly runCount: number
  readonly interactionCount: number
  readonly queue: readonly QueuedInputView[]
  readonly queueCount: number
  readonly activeRunId: string | null
  readonly focusedRunId?: string | null
  readonly activeRuns?: readonly {
    readonly runId: string
    readonly conversationId: string
    readonly branchId: string
  }[]
  /** Every active run's state across all conversations; absent when nothing runs. */
  readonly attention?: AttentionView
  readonly lastError: string | null
}

export function freezeView<T>(value: T): Readonly<T> {
  const seen = new WeakSet<object>()
  const freeze = (candidate: unknown): void => {
    if (candidate === null || typeof candidate !== 'object') return
    if (seen.has(candidate)) return
    seen.add(candidate)
    for (const child of Object.values(candidate)) freeze(child)
    Object.freeze(candidate)
  }
  freeze(value)
  return value as Readonly<T>
}
