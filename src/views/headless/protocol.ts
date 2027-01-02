import type { InputPart, InteractionResponse } from '@tangle-network/agent-interface'
import type { RunAdmissionReceipt } from '../../domain/receipts.js'
import { HEADLESS_COMMAND_NAMES, type HeadlessCommandName } from '../shared/headless-commands.js'
import type { UiEvent } from '../shared/intents.js'
import type { BraidViewModel, HeadlessState, HeadlessSummary } from '../shared/models.js'

export const BRAID_PROTOCOL_VERSION = 1 as const
export type StateProjection = 'full' | 'summary'

export const RPC_COMMAND_NAMES = HEADLESS_COMMAND_NAMES
export type RpcCommandName = HeadlessCommandName

export interface InitializeRequest {
  readonly version: 1
  readonly requestId: string
  readonly command: 'initialize'
  readonly params: {
    readonly workspace: string
    readonly subscribe?: boolean
  }
}

export interface GetStateRequest {
  readonly version: 1
  readonly requestId: string
  readonly command: 'get_state'
  readonly params?: {
    readonly projection?: StateProjection
  }
}

export interface SendRequest {
  readonly version: 1
  readonly requestId: string
  readonly operationId: string
  readonly command: 'send'
  readonly params: {
    readonly conversationId?: string
    readonly branchId?: string
    /** The turn's text. Optional when `parts` carries the input. */
    readonly text?: string
    /** Canonical input parts: text, and files or images named by an absolute path or a url. */
    readonly parts?: readonly InputPart[]
  }
}

export interface ShutdownRequest {
  readonly version: 1
  readonly requestId: string
  readonly command: 'shutdown'
  readonly operationId: string
  readonly params?: {
    readonly mode?: 'wait' | 'detach' | 'cancel'
  }
}

type SpecializedRpcCommand =
  | 'initialize'
  | 'get_state'
  | 'send'
  | 'shutdown'
  | 'queue'
  | 'steer'
  | 'cancel'
  | 'detach'
  | 'reconnect'
  | 'reconcile'
  | 'cancel_run'
  | 'respond_interaction'
  | 'cancel_interaction'
  | 'ask'
  | 'analyze'
  | 'compare'

type GenericRpcCommand = Exclude<RpcCommandName, SpecializedRpcCommand>

type ReadOnlyGenericRpcCommand =
  | 'subscribe'
  | 'unsubscribe'
  | 'list_profiles'
  | 'validate_profile'
  | 'list_connections'
  | 'list_conversations'
  | 'native_sessions'
  | 'automation_list'
  | 'get_graph'
  | 'get_activity'
  | 'get_details'
  | 'refresh_supervision'

type MutatingGenericRpcCommand = Exclude<GenericRpcCommand, ReadOnlyGenericRpcCommand>

interface GenericRpcRequestBase {
  readonly version: 1
  readonly requestId: string
  readonly params: Readonly<Record<string, unknown>>
}

export interface ReadOnlyGenericRpcRequest extends GenericRpcRequestBase {
  readonly command: ReadOnlyGenericRpcCommand
  readonly operationId?: string
}

export interface MutatingGenericRpcRequest extends GenericRpcRequestBase {
  readonly command: MutatingGenericRpcCommand
  readonly operationId: string
}

export type GenericRpcRequest = ReadOnlyGenericRpcRequest | MutatingGenericRpcRequest

interface RunControlRequestBase {
  readonly version: 1
  readonly requestId: string
  readonly operationId: string
}

interface RunTargetParams {
  readonly runId?: string
  readonly conversationId?: string
  readonly branchId?: string
}

export interface QueueRequest extends RunControlRequestBase {
  readonly command: 'queue'
  /** As `send`: `text`, canonical `parts`, or both. */
  readonly params: RunTargetParams & {
    readonly text?: string
    readonly parts?: readonly InputPart[]
  }
}

export interface SteerRequest extends RunControlRequestBase {
  readonly command: 'steer'
  readonly params: RunTargetParams & { readonly text: string }
}

export interface CancelRequest extends RunControlRequestBase {
  readonly command: 'cancel'
  readonly params: RunTargetParams & { readonly reason?: string }
}

export interface CancelRunRequest extends RunControlRequestBase {
  readonly command: 'cancel_run'
  readonly params: RunTargetParams & { readonly reason?: string }
}

export interface DetachRequest extends RunControlRequestBase {
  readonly command: 'detach'
  readonly params?: RunTargetParams
}

export interface RespondInteractionRequest extends RunControlRequestBase {
  readonly command: 'respond_interaction'
  readonly params: {
    readonly runId: string
    readonly interactionId: string
    readonly response: InteractionResponse
  }
}

export interface CancelInteractionRequest extends RunControlRequestBase {
  readonly command: 'cancel_interaction'
  readonly params: { readonly runId: string; readonly interactionId: string }
}

/** Analysis still uses the selected configuration; per-request routing is not implemented. */
interface UnsupportedAnalysisRouting {
  readonly profileRef?: never
  readonly connectionId?: never
}

export interface AskRequest extends RunControlRequestBase {
  readonly command: 'ask'
  readonly params: UnsupportedAnalysisRouting & {
    readonly source: string
    readonly question: string
    readonly budgetUsd?: number
    readonly totalTimeoutMs?: number
  }
}

export interface AnalyzeRequest extends RunControlRequestBase {
  readonly command: 'analyze'
  readonly params: UnsupportedAnalysisRouting & {
    readonly source: string
    readonly recipe?: string
    readonly analystIds?: readonly string[]
    readonly budgetUsd?: number
    readonly totalTimeoutMs?: number
  }
}

export interface CompareRequest extends RunControlRequestBase {
  readonly command: 'compare'
  readonly params: UnsupportedAnalysisRouting & { readonly left: string; readonly right: string }
}

export interface ReconnectRequest extends RunControlRequestBase {
  readonly command: 'reconnect'
  readonly params: { readonly runId: string }
}

export interface ReconcileRequest extends RunControlRequestBase {
  readonly command: 'reconcile'
  readonly params: { readonly runId: string }
}

export type BraidRequest =
  | InitializeRequest
  | GetStateRequest
  | SendRequest
  | ShutdownRequest
  | GenericRpcRequest
  | QueueRequest
  | SteerRequest
  | CancelRequest
  | DetachRequest
  | ReconnectRequest
  | ReconcileRequest
  | CancelRunRequest
  | RespondInteractionRequest
  | CancelInteractionRequest
  | AskRequest
  | AnalyzeRequest
  | CompareRequest

export interface AckResponse {
  readonly version: 1
  readonly type: 'ack'
  readonly requestId: string
  readonly revision: number
  readonly operationId?: string
  readonly command?: string
  readonly replayed?: boolean
  readonly runId?: string
  readonly control?: 'cancel' | 'steer' | 'queue' | 'detach' | 'reconnect' | 'respond_interaction'
  readonly outcome?: 'accepted' | 'already-applied' | 'rejected' | 'unknown'
  readonly position?: number
  readonly admission?: RunAdmissionReceipt
  readonly result?: unknown
  readonly notice?: string
}

export interface EventResponse {
  readonly version: 1
  readonly type: 'event'
  readonly sequence: number
  readonly revision: number
  readonly event: UiEvent
}

export interface FullStateResponse {
  readonly version: 1
  readonly type: 'state'
  readonly requestId: string
  readonly revision: number
  readonly projection: 'full'
  readonly state: HeadlessState
  readonly view: BraidViewModel
}

export interface SummaryStateResponse {
  readonly version: 1
  readonly type: 'state'
  readonly requestId: string
  readonly revision: number
  readonly projection: 'summary'
  readonly state: HeadlessSummary
}

export type StateResponse = FullStateResponse | SummaryStateResponse

export interface ErrorResponse {
  readonly version: 1
  readonly type: 'error'
  readonly requestId?: string
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly choices?: readonly string[]
}

export type BraidResponse = AckResponse | EventResponse | StateResponse | ErrorResponse
