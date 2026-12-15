import type { RetainedRunHandle } from '@tangle-network/agent-runtime/kernel'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import { abortable } from './abortable.js'
import type { RetainedExecutionPlan, RetainedTurnResult } from './retained-execution-contract.js'
import type { RetainedExecutionState } from './retained-execution-state.js'

// The event stream has ended, so the exact result is ready or the endpoint is stalled.
const RESULT_READ_TIMEOUT_MS = 60_000

const TERMINAL_STREAM_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled'])

export async function* streamRetainedExecution(input: {
  readonly runId: string
  readonly handle: RetainedRunHandle
  readonly plan: RetainedExecutionPlan
  readonly state: RetainedExecutionState
  readonly signal: AbortSignal
  readonly includeObservation: boolean
  readonly afterSequence: number
  readonly after?: string
  readonly terminalResult?: Promise<RetainedTurnResult>
  /** The run is already terminal from an earlier streamed status. */
  readonly afterTerminalStatus?: boolean
  /** Bounds the exact result read once the event stream has ended. */
  readonly resultTimeoutMs?: number
}): AsyncGenerator<RuntimeEventEnvelope> {
  const reader = new AbortController()
  const previous = input.state.replaceReader(input.runId, reader)
  previous?.abort(new DOMException('Reader replaced', 'AbortError'))
  const signal = AbortSignal.any([input.signal, reader.signal])
  let sequence = input.afterSequence
  try {
    if (input.includeObservation) {
      sequence += 1
      const observedAt = new Date().toISOString()
      const observation = await input.plan.observe()
      if (observation === undefined) {
        throw new Error('Retained execution observation is unavailable')
      }
      if (
        observation.providerEnvironmentId !== undefined &&
        observation.providerEnvironmentId !== input.handle.controlRef.environmentId
      ) {
        throw new Error('Retained execution observation conflicts with its exact control reference')
      }
      yield {
        runId: input.runId,
        eventId: `${input.runId}:execution-bound`,
        sequence,
        receivedAt: observedAt,
        event: {
          type: 'braid.execution.observed',
          observation:
            observation.providerEnvironmentId === undefined
              ? {
                  ...observation,
                  providerEnvironmentId: input.handle.controlRef.environmentId,
                }
              : observation,
          controlRef: input.handle.controlRef,
          timestamp: observedAt,
        },
      }
    }
    signal.throwIfAborted()
    const providerSequence = Math.max(0, input.afterSequence - 1)
    let terminalStatusSeen = input.afterTerminalStatus === true
    // The Bridge names a failed turn's cause in its error frame, which arrives as this status.
    let streamedFailure: string | undefined
    try {
      for await (const envelope of input.handle.events({
        ...(input.after === undefined
          ? {}
          : { after: { cursor: input.after, sequence: providerSequence } }),
        signal,
      })) {
        sequence = envelope.sequence + 1
        const event = envelope.event
        if (event.type === 'status' && TERMINAL_STREAM_STATUSES.has(event.status)) {
          terminalStatusSeen = true
          if (event.status === 'failed' && event.detail) streamedFailure = event.detail
        }
        yield { ...envelope, runId: input.runId, sequence }
      }
    } catch (error) {
      // A stream that already reported its terminal status carries no more run content, and
      // the exact result endpoint stays authoritative. Sandbox SDK 0.45 ends a failed run's
      // stream with a synthetic `done` that names the harness session, which the provider
      // rejects; without this read, the run's failure detail and usage are lost.
      if (!terminalStatusSeen || signal.aborted) throw error
    }
    // A stalled result endpoint must not hold the turn open. Cancellation does not abort this
    // read: a cancelled run still reports its exact final result through the terminal promise.
    // A referenced timer, unlike AbortSignal.timeout, keeps the process alive until the deadline.
    const deadline = new AbortController()
    const timer = setTimeout(
      () => deadline.abort(new DOMException('Retained result read timed out', 'TimeoutError')),
      input.resultTimeoutMs ?? RESULT_READ_TIMEOUT_MS,
    )
    let result: RetainedTurnResult
    try {
      result = await abortable(input.terminalResult ?? input.handle.result(), deadline.signal)
    } finally {
      clearTimeout(timer)
    }
    // A failed result read back without its error keeps the cause the stream already named.
    if (!result.success && result.error === undefined && streamedFailure !== undefined)
      result = { ...result, error: streamedFailure }
    sequence += 1
    yield input.plan.projectFinal({ runId: input.runId, sequence, result })
  } finally {
    input.state.clearReader(input.runId, reader)
  }
}
