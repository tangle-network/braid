/**
 * What the runner inside a native terminal is doing, as its provider observed it.
 *
 * A provider reports turn status and prompts on the terminal session's own event stream. Braid
 * journals them under this type because a turn that ends there leaves the process alive, while a
 * canonical `status` on a structured turn describes the whole run.
 */
export interface BraidTerminalAttentionEvent {
  readonly type: 'braid.terminal.attention'
  readonly state: TerminalAttentionState
  readonly reason: TerminalAttentionReason
  readonly timestamp: string
}

export type TerminalAttentionState = 'working' | 'waiting'

export type TerminalAttentionReason =
  | 'turn-started'
  | 'turn-completed'
  | 'turn-failed'
  | 'turn-cancelled'
  | 'prompt-shown'
  | 'prompt-closed'
  | 'process-exited'

/** The journal detail recorded with each change; stable codes, never provider text. */
export const TERMINAL_ATTENTION_DETAIL: Readonly<Record<TerminalAttentionReason, string>> = {
  'turn-started': 'TERMINAL_TURN_STARTED',
  'turn-completed': 'TERMINAL_TURN_COMPLETED',
  'turn-failed': 'TERMINAL_TURN_FAILED',
  'turn-cancelled': 'TERMINAL_TURN_CANCELLED',
  'prompt-shown': 'TERMINAL_PROMPT_SHOWN',
  'prompt-closed': 'TERMINAL_PROMPT_CLOSED',
  'process-exited': 'TERMINAL_PROCESS_EXITED',
}
