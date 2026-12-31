import type { AgentIntent, AgentRow } from '../domain/agent-attention.js'
import type { AgentOperation } from './agent-operations.js'

/** Only operator-safe reasons and repair commands belong in the queue. */
export class AgentSourceUnavailable extends Error {
  constructor(
    reason: string,
    readonly command?: string,
  ) {
    super(reason)
  }
}

/** The action was not sent, or the producer proved it had no effect, so the operator can decide again. */
export class AgentActionDeclined extends Error {
  constructor(
    message: string,
    /** The producer takes nothing under this ID any more: another try needs its own. */
    readonly spent = false,
  ) {
    super(message)
  }
}

/**
 * What a producer says became of one operation. `absent`: it never admitted that ID, so the same ID
 * is safe to send. `untracked`: it keeps no receipt, or its own receipt cannot say.
 */
export interface AgentReceipt {
  readonly state: 'settled' | 'accepted' | 'declined' | 'absent' | 'untracked'
  readonly message: string
}

export interface PendingAgentReceipt {
  readonly message: string
  readonly verify: (signal: AbortSignal) => Promise<string | undefined>
}

/** The source binds an action to the same host and native identity that supplied the row. */
export interface AgentEntry {
  /** Exact transport, source-reported place and native session id. Absent if any identity is missing. */
  readonly nativeSessionKey?: string
  /** What the producer compares before it acts, if it reports one. */
  readonly revision?: string
  readonly row: AgentRow
  readonly act: (intent: AgentIntent, signal: AbortSignal) => Promise<string | PendingAgentReceipt>
}

export interface AgentSource {
  readonly name: string
  read(signal: AbortSignal): Promise<readonly AgentEntry[]>
  /** Looks an operation up without acting. Rejects while the producer cannot be reached. */
  receipt?(operation: AgentOperation, signal: AbortSignal): Promise<AgentReceipt>
  close?(): Promise<void>
}
