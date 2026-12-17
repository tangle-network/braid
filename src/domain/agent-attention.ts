export const attentionStates = [
  'working',
  'needs-you',
  'idle',
  'done',
  'failed',
  'limited',
] as const
export type AgentAttentionState = (typeof attentionStates)[number]

export type AgentAnswerEffect = 'answers-question' | 'follow-up' | 'steer'

export type AgentWaitRecipient =
  | { readonly kind: 'owner' }
  | { readonly kind: 'supervisor'; readonly id: string }
export interface AgentRow {
  readonly id: string
  readonly binding: string
  readonly parentId?: string
  /** Undefined when an older source cannot identify the recipient. */
  readonly waitsOn?: AgentWaitRecipient | null
  readonly place: string
  readonly source: 'native-session' | 'fleet-lane' | 'runtime-worker' | 'braid-conversation'
  readonly title: string
  readonly state: AgentAttentionState
  readonly reason: string
  readonly since: string | null
  readonly summary: string
  readonly answerEffect?: AgentAnswerEffect
  readonly actions: readonly AgentAction[]
}

export type AgentAction = 'open' | 'answer' | 'cancel'
export type AgentIntent =
  | {
      readonly kind: 'open' | 'cancel'
      readonly id: string
      readonly binding: string
      readonly operationId: string
    }
  | {
      readonly kind: 'answer'
      readonly id: string
      readonly binding: string
      readonly operationId: string
      readonly text: string
    }

export interface AgentQueue {
  readonly rows: readonly AgentRow[]
  readonly loading: readonly string[]
  readonly unavailable: readonly string[]
}
