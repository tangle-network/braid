import type { BraidEvent, ProviderEventMeta } from '../domain/events.js'
import {
  type BraidTerminalAttentionEvent,
  TERMINAL_ATTENTION_DETAIL,
} from '../domain/terminal-attention.js'

/**
 * A native terminal session that waits for its user is a waiting run, the same state a pending
 * interaction gives a structured run, so every view that marks one marks the other.
 */
export function terminalAttentionStatusEvent(
  runId: string,
  event: BraidTerminalAttentionEvent,
  provider: ProviderEventMeta,
): BraidEvent {
  return {
    kind: 'run.status.changed',
    runId,
    // A run read while detached stays detached; the detail alone says what its runner does.
    status:
      event.detached === true ? 'detached' : event.state === 'waiting' ? 'waiting' : 'streaming',
    detail: TERMINAL_ATTENTION_DETAIL[event.reason],
    provider,
  }
}
