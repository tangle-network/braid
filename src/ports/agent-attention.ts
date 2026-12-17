import type { AgentIntent, AgentRow } from '../domain/agent-attention.js'

export interface PendingAgentReceipt {
  readonly message: string
  readonly verify: (signal: AbortSignal) => Promise<string | undefined>
}

/** The source binds an action to the same host and native identity that supplied the row. */
export interface AgentEntry {
  /** Exact transport, source-reported place and native session id. Absent if any identity is missing. */
  readonly nativeSessionKey?: string
  readonly row: AgentRow
  readonly act: (intent: AgentIntent, signal: AbortSignal) => Promise<string | PendingAgentReceipt>
}

export interface AgentSource {
  readonly name: string
  read(signal: AbortSignal): Promise<readonly AgentEntry[]>
  close?(): Promise<void>
}
