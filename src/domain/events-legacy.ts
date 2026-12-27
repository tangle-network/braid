import type { InteractionBinding, InteractionRequest } from '@tangle-network/agent-interface'
import type { AgentTaskStatus } from '@tangle-network/agent-runtime'
import type { TurnUsage } from './entities.js'
import type { AutomationRuleRecord } from './entities-runtime.js'
import type { Digest } from './ids.js'
import type { NativeContinuationRefusalRecord } from './native-continuation-refusal.js'
import type { RunAdmissionReceipt } from './receipts.js'
import type { RunnerCommand } from './runner-commands.js'
import type { RuntimeEventEnvelope } from './runtime-events.js'
import type { BraidMessagePart } from './state.js'
import type { TurnAttachment } from './turn-input.js'

export interface ProviderEventMeta {
  readonly eventId: string
  readonly providerSequence: number
  /** The first provider sequence a merged event stands for; `providerSequence` is the last. */
  readonly firstProviderSequence?: number
  readonly cursor?: string
  readonly occurredAt?: string
  readonly receivedAt?: string
}

export type RunTerminalStatus = AgentTaskStatus | 'cancelled' | 'expired' | 'unknown'

export type BraidControlKind = 'cancel' | 'steer' | 'queue' | 'detach' | 'reconnect'

/** The W0 stream used these five events before the complete domain existed. */
export type LegacyBraidEvent =
  | {
      readonly kind: 'workspace.opened'
      readonly workspace: string
    }
  | {
      readonly kind: 'draft.changed'
      readonly text: string
    }
  | {
      readonly kind: 'run.requested'
      readonly operationId: string
      readonly runId: string
      readonly turnId: string
      readonly userMessageId: string
      readonly assistantMessageId: string
      readonly text: string
      readonly requestDigest?: string
      readonly receipt?: RunAdmissionReceipt
    }
  | {
      readonly kind: 'run.text.delta'
      readonly runId: string
      readonly text: string
      readonly provider?: ProviderEventMeta
    }
  | {
      readonly kind: 'run.part.updated'
      readonly runId: string
      readonly part: BraidMessagePart
      readonly delta?: string
      /** Replaceable tail after the part's committed prefix. */
      readonly preview?: string
      readonly provider?: ProviderEventMeta
    }
  | {
      readonly kind: 'run.reasoning.delta'
      readonly runId: string
      readonly partId: string
      readonly text: string
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.tool.call'
      readonly runId: string
      readonly partId: string
      readonly toolName: string
      readonly callId?: string
      readonly input?: unknown
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.tool.result'
      readonly runId: string
      readonly partId: string
      readonly toolName: string
      readonly callId?: string
      readonly result?: unknown
      readonly error?: string
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.artifact'
      readonly runId: string
      readonly artifactId: string
      readonly name?: string
      readonly mimeType?: string
      readonly uri?: string
      readonly metadata?: Readonly<Record<string, unknown>>
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.proposal'
      readonly runId: string
      readonly proposalId: string
      readonly title: string
      readonly status?: 'pending' | 'approved' | 'rejected'
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.warning'
      readonly runId: string
      readonly code: string
      readonly message: string
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.usage'
      readonly runId: string
      readonly usage: TurnUsage
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.cost'
      readonly runId: string
      readonly costUsd: number
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.error'
      readonly runId: string
      readonly message: string
      readonly recoverable: boolean
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.interaction'
      readonly runId: string
      readonly request: InteractionRequest
      readonly responseBinding: InteractionBinding
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.interaction.cancelled'
      readonly runId: string
      readonly interactionId: string
      readonly reason?: string
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.interaction.response.requested'
      readonly runId: string
      readonly interactionId: string
      readonly operationId: string
      readonly outcome: 'accepted' | 'declined' | 'cancelled'
      readonly dataDigest?: Digest
      readonly containsSecret: boolean
      readonly automationRule?: AutomationRuleRecord
    }
  | {
      readonly kind: 'run.interaction.responded'
      readonly runId: string
      readonly interactionId: string
      readonly operationId: string
      readonly outcome: 'accepted' | 'declined' | 'cancelled' | 'unknown'
      readonly dataDigest?: Digest
      readonly containsSecret: boolean
      readonly detail?: string
    }
  | {
      readonly kind: 'run.provider.event'
      readonly runId: string
      readonly envelope: RuntimeEventEnvelope
      readonly provider: ProviderEventMeta
    }
  | {
      readonly kind: 'run.cancel.requested'
      readonly operationId: string
      readonly runId: string
      readonly reason?: string
    }
  | {
      readonly kind: 'run.finished'
      readonly runId: string
      readonly status: RunTerminalStatus
      readonly finalText: string
      /** Appends a sanitized terminal suffix to already persisted stream text. */
      readonly finalTextMode?: 'append'
      readonly usage: TurnUsage
      readonly error?: string
      readonly reason?: string
      /** The provider refused to continue the native session; what it said and what comes next. */
      readonly nativeContinuationRefusal?: NativeContinuationRefusalRecord
      readonly provider?: ProviderEventMeta
    }
  | {
      readonly kind: 'run.control.requested'
      readonly runId: string
      readonly operationId: string
      readonly control: BraidControlKind
      readonly digest: string
      /** Present even for absent session/cursor values, so restart cannot rebind a retry. */
      readonly binding?: {
        readonly providerSessionId?: string
        readonly cursor?: string
      }
      readonly text?: string
      readonly reason?: string
    }
  | {
      readonly kind: 'run.control.acknowledged'
      readonly runId: string
      readonly operationId: string
      readonly control: BraidControlKind
      readonly outcome: 'accepted' | 'already-applied' | 'rejected' | 'unknown'
      readonly detail?: string
    }
  | {
      readonly kind: 'run.queue.added'
      readonly runId: string
      readonly operationId: string
      readonly text: string
      /** Files and images queued with the text; they travel with it when the queue drains. */
      readonly attachments?: readonly TurnAttachment[]
      readonly position: number
      readonly conversationId?: string
      readonly branchId?: string
    }
  | {
      readonly kind: 'run.queue.removed'
      readonly runId: string
      readonly operationId: string
    }
  | {
      /** The provider's list of the runner's own slash commands, read after the run ended. */
      readonly kind: 'run.commands.advertised'
      readonly runId: string
      readonly commands: readonly RunnerCommand[]
    }
  | {
      readonly kind: 'run.detached'
      readonly runId: string
      readonly cursor?: string
      readonly detail?: string
    }
  | {
      readonly kind: 'run.reconnecting'
      readonly runId: string
      readonly after?: string
      /** Plain reason, such as a silent provider stream. */
      readonly detail?: string
    }
  | {
      readonly kind: 'run.unknown'
      readonly runId: string
      readonly detail: string
      readonly pendingText?: string
    }
  | {
      readonly kind: 'application.shutdown.requested'
      readonly operationId: string
      readonly mode?: 'wait' | 'cancel' | 'detach'
    }
  | {
      readonly kind: 'application.shutdown.completed'
      readonly operationId: string
    }
