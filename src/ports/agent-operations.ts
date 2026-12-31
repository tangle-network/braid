import type { AgentAction } from '../domain/agent-attention.js'

/** One submitted action whose outcome Braid has not finished reading. It never holds the message. */
export interface AgentOperation {
  readonly id: string
  readonly source: string
  readonly row: string
  readonly title: string
  readonly kind: Exclude<AgentAction, 'open'>
  readonly at: string
  /** SHA-256 of the kind, row, revision and text. Only an equal request may reuse the ID. */
  readonly digest?: string
  /** The producer took it; only its delivery is still open. */
  readonly accepted?: true
  /** It had not arrived when another request was sent in its place; it can still arrive late. */
  readonly replaced?: true
  /** The producer declined a repeat under this ID for good, so nothing is sent under it again. */
  readonly spent?: true
}

/** Outlives the console, so an uncertain action keeps the ID its producer knows it by. */
export interface AgentOperationStore {
  list(): Promise<readonly AgentOperation[]>
  /** Resolves only once the operation would survive this process. */
  save(operation: AgentOperation): Promise<void>
  remove(id: string): Promise<void>
}
