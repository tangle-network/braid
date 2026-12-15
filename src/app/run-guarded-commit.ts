import type { BraidEvent } from '../domain/events.js'
import type { BraidState, RunStatus } from '../domain/state.js'
import type { JournalWriter, StateReader } from './application-ports.js'

/**
 * Commits events that rest on a run status read earlier, only while `admit` holds on the state
 * they apply to. Between that read and the write, the run's own stream, a queued transition or
 * another Braid process on the same journal can move the run. The reducer refuses a
 * reconciliation whose `from` is stale and a second terminal status, and either refusal closes
 * Braid; a reconnect or unknown would reopen or blank a run that ended. A moved run skips the
 * write. Resolves whether the events were committed.
 */
export async function commitWhile(
  context: StateReader & JournalWriter,
  events: readonly BraidEvent[],
  admit: (state: BraidState) => boolean,
): Promise<boolean> {
  if (context.commitBatchAndWait !== undefined) return context.commitBatchAndWait(events, admit)
  if (!admit(context.currentState())) return false
  for (const event of events) await context.commitAndWait(event)
  return true
}

export function whileRunStatus(
  runId: string,
  admits: (status: RunStatus) => boolean,
): (state: BraidState) => boolean {
  return (state) => {
    const run = state.runs.find((candidate) => candidate.id === runId)
    return run !== undefined && admits(run.status)
  }
}
