import {
  attentionSummary,
  conversationAttention,
  type RunAttention,
  runAttention,
} from '../../domain/attention.js'
import type { BraidState } from '../../domain/state.js'
import type { AttentionView, ConversationAttentionView } from './models.js'

/** Every active run's state for views that show more than the open conversation. */
export function attentionViewFor(state: BraidState): AttentionView | undefined {
  const runs = runAttention(state)
  if (runs.length === 0) return undefined
  return {
    ...attentionSummary(runs),
    runs: runs.map((run) => ({ conversationId: run.conversationId, ...runView(run) })),
  }
}

/** One conversation's most pressing active run; undefined when nothing runs in it. */
export function conversationAttentionViewFor(
  state: BraidState,
  conversationId: string,
): ConversationAttentionView | undefined {
  const run = conversationAttention(runAttention(state), conversationId)
  return run === undefined ? undefined : runView(run)
}

/** The words every surface uses for one state, so the list, the strip and the status line agree. */
export function attentionLabel(attention: Pick<ConversationAttentionView, 'state'>): string {
  switch (attention.state) {
    case 'waiting':
      return 'waiting for you'
    case 'working':
      return 'working'
    case 'detached':
      return 'running remotely'
  }
}

function runView(run: RunAttention): ConversationAttentionView {
  return {
    state: run.state,
    ...(run.need === undefined ? {} : { need: run.need }),
    ...(run.interactionId === undefined ? {} : { interactionId: run.interactionId }),
    ...(run.secret === undefined ? {} : { secret: run.secret }),
    runId: run.runId,
    branchId: run.branchId,
    terminal: run.terminal,
  }
}
