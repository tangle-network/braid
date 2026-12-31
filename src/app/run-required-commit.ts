import type { BraidEvent } from '../domain/events.js'
import type { JournalWriter, RuntimeStreamSanitizerAccess } from './application-ports.js'

/** Commits how a run ended, with the text its stream had not shown yet. */
export async function commitRequiredRecovery(
  context: JournalWriter & RuntimeStreamSanitizerAccess,
  event: BraidEvent,
): Promise<void> {
  let durableEvent = event
  if (event.kind === 'run.finished' && event.finalText.length === 0) {
    const pending = context.streamSanitizer.finish(event.runId, 'text')
    if (pending.length > 0) durableEvent = { ...event, finalText: pending, finalTextMode: 'append' }
  } else if (event.kind === 'run.unknown') {
    const pending = context.streamSanitizer.finish(event.runId, 'text')
    if (pending.length > 0) durableEvent = { ...event, pendingText: pending }
  }
  const commit = context.commitAndWaitRecovery ?? context.commitAndWait
  const result = commit(durableEvent)
  if (result !== undefined) await result
  if (event.kind === 'run.finished' || event.kind === 'run.unknown')
    context.streamSanitizer.reset(event.runId)
}
