import type { AgentExactRunControlRef } from '@tangle-network/agent-interface'
import type {
  NativeContextContinuationExecution,
  RetainedRunHandle,
} from '@tangle-network/agent-runtime/kernel'
import type { TurnUsage } from '../../domain/entities.js'
import type { ExecutionEnvironmentObservation } from '../../domain/execution-observation.js'
import type { RunnerCommand } from '../../domain/runner-commands.js'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import type {
  ExecuteTurnInput,
  ProviderRunSnapshot,
  RetainedExecutionRecoveryContext,
  RetainedRunAdmissionRecord,
  RetainedRunAdmissionRecorder,
  RunCapabilities,
} from '../../ports/execution.js'

export interface RetainedResultProjection {
  readonly text: string
  readonly usage: TurnUsage
  readonly error?: string
}

export type RetainedTurnResult = Extract<
  NativeContextContinuationExecution,
  { readonly result: unknown }
>['result']

/** Provider-specific facts and operations needed by the retained lifecycle. */
export interface RetainedExecutionPlan {
  readonly providerName: string
  /** Unknown until a provider with server-issued ids admits the first run. */
  readonly environmentId?: string
  readonly providerSessionId?: string
  readonly model: string
  readonly capabilities: RunCapabilities
  readonly materializationReceipt: Readonly<Record<string, unknown>>
  readonly start: (input: ExecuteTurnInput) => Promise<RetainedRunHandle>
  readonly reconnect: (
    controlRef: AgentExactRunControlRef,
    signal?: AbortSignal,
  ) => Promise<RetainedRunHandle | null>
  /** Recover a persisted intent or pre-dispatch admission with Runtime. */
  readonly recover?: (
    input: RetainedExecutionRecoveryContext & {
      readonly admission: RetainedRunAdmissionRecord
      readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
      readonly signal?: AbortSignal
    },
  ) => Promise<RetainedRunHandle | null>
  /**
   * `recover` sends a turn that never reached the provider, so a run without a provider record is
   * still going to run: its status is `reconnecting`, not lost.
   */
  readonly resumesUndispatchedTurn?: true
  readonly discover: (
    braidRunId: string,
    signal?: AbortSignal,
  ) => Promise<AgentExactRunControlRef | null>
  readonly observe: () => Promise<ExecutionEnvironmentObservation | undefined>
  /** Present only when the provider lists the runner's own slash commands for this session. */
  readonly runnerCommands?: (signal?: AbortSignal) => Promise<readonly RunnerCommand[]>
  /**
   * Provider options one turn needs beyond its content, such as the runner's own plan mode.
   * The first turn of a session and every continued turn ask the same way.
   */
  readonly turnOptions?: (
    input: Pick<ExecuteTurnInput, 'interactions'>,
  ) => Readonly<Record<string, unknown>> | undefined
  /**
   * Present only when the provider can say whether it admits a native continuation that names the
   * boundary it observed after refusing one, as when the runner moved its own session on.
   */
  readonly admitsObservedBoundary?: () => Promise<boolean>
  /** Present only when the provider keeps something between turns that a close releases. */
  readonly closeSession?: (
    controlRef: AgentExactRunControlRef,
    signal?: AbortSignal,
  ) => Promise<void>
  readonly projectStatus: (input: {
    readonly status: string | null
    readonly detached: boolean
  }) => ProviderRunSnapshot['status']
  readonly isTerminalStatus: (status: ProviderRunSnapshot['status']) => boolean
  readonly projectResult: (result: RetainedTurnResult) => RetainedResultProjection
  readonly projectFinal: (input: {
    readonly runId: string
    readonly sequence: number
    readonly result: RetainedTurnResult
  }) => RuntimeEventEnvelope
}

export interface RetainedExecutionDriver {
  readonly resolve: (input: ExecuteTurnInput) => Promise<RetainedExecutionPlan>
  /** Resolve the provider connection for a verified same-session continuation. */
  readonly continue?: (
    input: ExecuteTurnInput,
    controlRef: AgentExactRunControlRef,
  ) => Promise<RetainedExecutionPlan>
  readonly recover: (
    input: {
      readonly runId: string
      readonly providerSessionId?: string
      readonly controlRef?: AgentExactRunControlRef
      readonly signal?: AbortSignal
    } & RetainedExecutionRecoveryContext,
  ) => Promise<RetainedExecutionPlan>
}
