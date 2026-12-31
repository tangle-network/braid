import type { BraidEvent } from './events.js'
import { QUEUED_NOT_SENT } from './recovered-message.js'
import type { BackgroundWait } from './runtime-projection.js'
import type { BraidState } from './state.js'

/** Provider events that say nothing about whether the model works. */
const SILENT_ON_WORK: ReadonlySet<string> = new Set(['raw', 'child-task'])

/**
 * Keeps `run.backgroundWait` in step with the run's own events.
 *
 * A `tool-heartbeat` for a call that has already returned can only mean the work that call left in
 * the background: the model's turn is over, and the provider keeps the run open for that work. A
 * heartbeat for a call that still runs is an ordinary tool. A call the bounded transcript no longer
 * holds counts as returned, so a long run never loses sight of its background work. Whatever the
 * runner says next, on a message or because the work ended, means the model works again.
 */
export function withBackgroundWait(state: BraidState, event: BraidEvent): BraidState {
  if (!('provider' in event) || event.provider === undefined) return state
  if (!('runId' in event) || event.runId === undefined) return state
  const { runId } = event
  const run = state.runs.find((candidate) => candidate.id === runId)
  if (run === undefined) return state
  if (event.kind === 'run.provider.event' && SILENT_ON_WORK.has(event.envelope.event.type))
    return state
  // Braid's own line about a waiting message, not a word of the runner.
  if (event.kind === 'run.warning' && event.code === QUEUED_NOT_SENT) return state
  const wait = backgroundWaitFrom(state, runId, event)
  if (wait === undefined && run.backgroundWait === undefined) return state
  return {
    ...state,
    runs: state.runs.map((candidate) => {
      if (candidate.id !== runId) return candidate
      const { backgroundWait: _previous, ...working } = candidate
      return wait === undefined ? working : { ...working, backgroundWait: wait }
    }),
  }
}

function backgroundWaitFrom(
  state: BraidState,
  runId: string,
  event: BraidEvent,
): BackgroundWait | undefined {
  if (event.kind !== 'run.provider.event') return undefined
  const heartbeat = event.envelope.event
  if (heartbeat.type !== 'tool-heartbeat') return undefined
  const running = state.messages.some(
    (message) =>
      message.runId === runId &&
      message.parts.some((part) => part.id === heartbeat.partId && part.status === 'running'),
  )
  if (running) return undefined
  const elapsedMs = Number.isFinite(heartbeat.elapsedMs) ? Math.max(0, heartbeat.elapsedMs) : 0
  return {
    toolName: heartbeat.toolName,
    since: new Date(Date.parse(event.envelope.receivedAt) - elapsedMs).toISOString(),
  }
}
