import type { StorageFailureDiagnostic } from '../../app/storage-failure-diagnostic.js'
import type { AutomationRuleScope } from '../../domain/entities-interactions.js'
import type { RunAdmissionReceipt } from '../../domain/receipts.js'
import type { TurnAttachment } from '../../domain/turn-input.js'
import type { CommandName } from './command-table.js'
import type { HeadlessCommandName } from './headless-commands.js'

export type InteractionResponseValue =
  | {
      readonly outcome: string
      readonly value?: string | number | boolean
      readonly data?: Readonly<Record<string, string | number | boolean | readonly string[]>>
    }
  | { readonly outcome: 'cancel'; readonly data?: never }

export type BraidIntent =
  | {
      readonly type: 'send'
      readonly operationId: string
      readonly text: string
      /** Files and images sent with the text, as canonical input parts. */
      readonly attachments?: readonly TurnAttachment[]
      /** Set by the terminal composer: each `@path` in the text that names a file is attached. */
      readonly composerReferences?: true
      readonly conversationId?: string
      readonly branchId?: string
    }
  | {
      readonly type: 'set-draft'
      readonly operationId: string
      readonly text: string
      readonly conversationId?: string
      readonly branchId?: string
    }
  | {
      readonly type: 'queue'
      readonly operationId: string
      readonly text: string
      readonly attachments?: readonly TurnAttachment[]
      /** Set by the terminal composer: each `@path` in the text that names a file is attached. */
      readonly composerReferences?: true
      readonly runId?: string
    }
  | {
      readonly type: 'steer'
      readonly operationId: string
      readonly text: string
      readonly runId?: string
    }
  | {
      readonly type: 'cancel-run'
      readonly operationId: string
      readonly runId?: string
      readonly reason?: string
    }
  | {
      readonly type: 'focus-run'
      readonly operationId: string
      readonly runId: string
    }
  | {
      readonly type: 'respond-interaction'
      readonly operationId: string
      readonly runId: string
      readonly interactionId: string
      readonly response: InteractionResponseValue
    }
  | {
      readonly type: 'create-interaction-automation'
      readonly operationId: string
      readonly ruleId: string
      readonly runId: string
      readonly interactionId: string
      readonly response: InteractionResponseValue
      readonly responseScope: AutomationRuleScope
      readonly confirmPersistent: boolean
    }
  | {
      readonly type: 'run-command'
      readonly operationId?: string
      readonly command: CommandName
      readonly args: readonly string[]
    }
  | {
      readonly type: 'headless-command'
      readonly command: HeadlessCommandName
      readonly operationId?: string
      readonly params: Readonly<Record<string, unknown>>
    }
  | { readonly type: 'refresh-supervision'; readonly workerId?: string }
  | {
      readonly type: 'open-surface'
      readonly surface: 'activity' | 'graph' | 'details' | 'fork' | 'help' | 'settings'
      readonly query?: string
      readonly remoteEndpointEnv?: string
      readonly discoveryRunId?: string
    }
  | { readonly type: 'resize'; readonly columns: number; readonly rows: number }
  | {
      readonly type: 'shutdown'
      readonly closeOwnedBridgeSessions?: boolean
      readonly operationId: string
      readonly mode?: 'wait' | 'detach' | 'cancel'
    }

export type UiDispatchResult =
  | {
      readonly kind: 'accepted'
      readonly operationId?: string
      readonly revision: number
      readonly replayed?: boolean
      readonly runId?: string
      readonly control?:
        | 'cancel'
        | 'steer'
        | 'queue'
        | 'detach'
        | 'reconnect'
        | 'respond_interaction'
      readonly outcome?: 'accepted' | 'already-applied' | 'rejected' | 'unknown'
      readonly position?: number
      readonly admission?: RunAdmissionReceipt
      readonly completion?: Promise<void>
      readonly data?: unknown
      readonly notice?: string
    }
  | {
      readonly kind: 'unavailable'
      readonly code: 'CAPABILITY_UNAVAILABLE' | 'CONTEXT_TRANSFER_UNAVAILABLE' | 'INVALID_INTENT'
      readonly reason: string
    }
  | {
      readonly kind: 'error'
      readonly code: string
      readonly message: string
      readonly retryable: boolean
    }

export interface UiEvent {
  readonly sequence: number
  readonly revision: number
  readonly kind: string
  readonly payload: Readonly<Record<string, unknown>>
}

export type UiSubscriber = (view: import('./models.js').BraidViewModel, event?: UiEvent) => void

export interface UiFrameTiming {
  /** Number of accepted updates represented by this delivered view. */
  readonly queuedUpdates: number
  /** Milliseconds from the first queued update until projection begins. */
  readonly queueDelayMs: number
  /** Milliseconds spent producing the immutable view model. */
  readonly projectionMs: number
  /** Milliseconds spent applying the view to the subscriber. */
  readonly subscriberMs: number
  /** Milliseconds from the first queued update through subscriber completion. */
  readonly totalMs: number
  readonly revision?: number
  readonly eventSequence?: number
}

export interface UiSubscriptionOptions {
  /** Event delivery is lossless; frame delivery combines only repeated stream deltas. */
  readonly delivery?: 'event' | 'frame'
  /** Target interval for frame delivery; lifecycle and explicit refreshes remain immediate. */
  readonly frameIntervalMs?: number
  /** Optional millisecond observer that cannot alter delivery if it throws. */
  readonly onFrameTiming?: (timing: UiFrameTiming) => void
}

export interface BraidUiController {
  view(): import('./models.js').BraidViewModel
  state(): import('./models.js').HeadlessState
  /** The latched storage failure and the frames of the write that failed, once storage failed. */
  storageFailureDiagnostic?(): StorageFailureDiagnostic | undefined
  events(): readonly UiEvent[]
  initialize(workspace: string): Promise<UiDispatchResult>
  subscribe(subscriber: UiSubscriber, options?: UiSubscriptionOptions): () => void
  dispatch(intent: BraidIntent): Promise<UiDispatchResult>
  waitForIdle(): Promise<import('./models.js').BraidViewModel>
  close?(): Promise<void>
}
