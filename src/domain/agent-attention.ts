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
  readonly nativeSessionId?: string
  readonly evidence?: { readonly path: string; readonly at: string | number }
  /** Native evidence attached to the Fleet lane which owns this session. */
  readonly nativeSession?: Pick<
    AgentRow,
    'id' | 'title' | 'state' | 'reason' | 'summary' | 'since' | 'evidence'
  > & {
    readonly openSource?: 'native-session' | 'fleet-lane'
  }
  readonly parentId?: string
  /** Undefined when an older source cannot identify the recipient. */
  readonly waitsOn?: AgentWaitRecipient | null
  readonly place: string
  readonly source: 'native-session' | 'fleet-lane' | 'runtime-worker' | 'braid-conversation'
  readonly title: string
  readonly state: AgentAttentionState
  readonly reason: string
  readonly since: string | null
  /** When the owner last wrote to this agent, as its source reports it; absent when unreported. */
  readonly ownerRepliedAt?: string
  readonly summary: string
  readonly answerEffect?: AgentAnswerEffect
  /** The asker marked the answer secret: it is typed into the agent's own prompt, never sent as a message. */
  readonly answerSecret?: true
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

export interface AgentSourceIssue {
  readonly name: string
  readonly reason: string
  /** Run on the named source host unless the reason identifies the local SSH client. */
  readonly command?: string
}

export interface AgentQueue {
  readonly sourceIssues?: readonly AgentSourceIssue[]
  readonly rows: readonly AgentRow[]
  readonly loading: readonly string[]
  readonly unavailable: readonly string[]
}
