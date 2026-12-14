import type { AgentInteractiveSessionStatus } from '@tangle-network/agent-interface'
import type {
  RetainedInteractiveAdmission,
  RetainedInteractiveRunHandle,
  RetainedInteractiveStartedAdmission,
} from '@tangle-network/agent-runtime/kernel'
import type { TurnUsage } from '../../domain/entities.js'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import type { ProviderRunSnapshot } from '../../ports/execution.js'
import type { NativeInteractiveRunOutcome } from '../../ports/native-interactive-execution.js'
import type { PreparedTangleRetainedConnection } from './production-tangle-sandbox-backend.js'
import type { RetainedTurnResult } from './retained-execution-contract.js'
import type { TangleInteractiveRecoveryInput } from './tangle-retained-interactive-contract.js'
import { interactiveSessionId } from './tangle-retained-interactive-contract.js'
import type { InteractiveObserverPoint } from './tangle-retained-interactive-observer.js'

export function partialInteractiveStatus(
  runId: string,
  admission: Exclude<RetainedInteractiveAdmission, RetainedInteractiveStartedAdmission>,
): ProviderRunSnapshot {
  const sessionId = interactiveSessionId(admission)
  return sessionId === undefined
    ? { runId, status: 'unknown', detail: `replayable:${admission.phase}` }
    : { runId, status: 'unknown', sessionId, detail: `replayable:${admission.phase}` }
}

export function interactiveStatusDetail(status: AgentInteractiveSessionStatus): string {
  if (status.state === 'unknown') return status.message
  if (!('reason' in status)) return 'interactive session running'
  return !('exitCode' in status) || status.exitCode === undefined
    ? `interactive session ${status.reason}`
    : `interactive session ${status.reason} with code ${status.exitCode}`
}

export function interactiveStatus(
  status: AgentInteractiveSessionStatus,
  detached: boolean,
  waiting = false,
): ProviderRunSnapshot['status'] {
  if (detached && status.state === 'running') return 'detached'
  // The process runs in both cases; the provider's last observed turn says which.
  if (status.state === 'running') return waiting ? 'waiting' : 'streaming'
  if (status.state === 'exited' && status.reason !== 'lost') return 'completed'
  return 'unknown'
}

/** The provider's own report that the process exited, and whether a stop ended it. */
export type ProviderExitOutcome = Extract<
  NativeInteractiveRunOutcome,
  { readonly kind: 'exited' }
> & { readonly stopped?: true }

export async function terminalOutcome(
  handle: RetainedInteractiveRunHandle,
  signal?: AbortSignal,
): Promise<ProviderExitOutcome | undefined> {
  const status = await handle.status(signal === undefined ? undefined : { signal })
  if (status.state !== 'exited') return undefined
  return {
    kind: 'exited',
    ...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
    ...(status.exitSignal === undefined ? {} : { exitSignal: status.exitSignal }),
    // Any Braid process may send the stop; the provider's status names it for all of them.
    ...(status.reason === 'stopped' ? { stopped: true as const } : {}),
  }
}

/** Where a terminal session's journal stands when Braid follows it again. */
export interface InteractiveReplayPoint {
  /** The last position already journaled for this run; zero for a new run. */
  readonly sequence: number
  /** The run's final event is already journaled. */
  readonly final: boolean
  /** Where the provider's observer stream resumes; absent when it starts from its first event. */
  readonly observer?: InteractiveObserverPoint
  /**
   * Braid journaled a notice of its own after the last cursor. It writes one only when the process
   * has exited without an observed event, so the observer stream is not read again.
   */
  readonly observerClosed?: true
}

/**
 * A terminal session's journal holds the execution observation at position 1, then the provider's
 * observer events under the provider's own cursors, then the final event. Braid's own cursors name
 * only the first and the last, so a saved provider cursor resumes the observer stream after it.
 */
export function replayPoint(
  input: Pick<TangleInteractiveRecoveryInput, 'after' | 'afterSequence'>,
  runId: string,
  handle: RetainedInteractiveRunHandle,
): InteractiveReplayPoint {
  const own = interactiveCursorPrefix(runId, handle)
  if (input.after === undefined) {
    const sequence = input.afterSequence ?? 0
    return { sequence, final: sequence >= 2 }
  }
  if (!input.after.startsWith(own)) {
    if (input.after.startsWith(`${runId}:interactive:`)) {
      throw new Error('Interactive replay cursor belongs to another process')
    }
    if (input.afterSequence === undefined || input.afterSequence < 2) {
      throw new Error('Interactive replay cursor conflicts with the saved sequence')
    }
    return {
      sequence: input.afterSequence,
      final: false,
      observer: { cursor: input.after, sequence: input.afterSequence - 1 },
    }
  }
  const cursorSequence = Number(input.after.slice(own.length))
  if (!Number.isSafeInteger(cursorSequence) || cursorSequence < 0) {
    throw new Error('Interactive replay cursor is malformed')
  }
  const sequence = input.afterSequence ?? cursorSequence
  if (sequence < cursorSequence || (cursorSequence !== 1 && sequence !== cursorSequence)) {
    throw new Error('Interactive replay cursor conflicts with the saved sequence')
  }
  if (cursorSequence >= 2) return { sequence, final: true }
  return sequence > cursorSequence
    ? { sequence, final: false, observerClosed: true }
    : { sequence, final: false }
}

export async function observedEnvelope(
  runId: string,
  handle: RetainedInteractiveRunHandle,
  prepared: PreparedTangleRetainedConnection,
  sequence: number,
): Promise<RuntimeEventEnvelope> {
  const observation = await prepared.observation.snapshot()
  if (observation === undefined) throw new Error('Tangle interactive observation is unavailable')
  const receivedAt = new Date().toISOString()
  return {
    runId,
    eventId: `${runId}:interactive:${handle.ref.incarnationId}:observed`,
    sequence,
    cursor: interactiveCursor(runId, handle, sequence),
    occurredAt: receivedAt,
    receivedAt,
    event: {
      type: 'braid.execution.observed',
      observation,
      controlRef: handle.ref.run,
      timestamp: receivedAt,
    },
  }
}

/**
 * Journaled beside the final event when the provider's observer stream failed and never produced
 * an event, so a terminal session with no transcript says why instead of looking idle.
 */
export function observerUnavailableEnvelope(
  runId: string,
  handle: RetainedInteractiveRunHandle,
  sequence: number,
  cause: string,
): RuntimeEventEnvelope {
  const timestamp = new Date().toISOString()
  return {
    runId,
    eventId: `${runId}:interactive:${handle.ref.incarnationId}:observer-unavailable`,
    sequence,
    occurredAt: timestamp,
    receivedAt: timestamp,
    event: {
      type: 'warning',
      code: 'TERMINAL_OBSERVER_UNAVAILABLE',
      message: `The terminal reported no activity to Braid: ${cause}`,
    },
  }
}

export function terminalEnvelope(
  runId: string,
  handle: RetainedInteractiveRunHandle,
  prepared: PreparedTangleRetainedConnection,
  outcome: Exclude<NativeInteractiveRunOutcome, { readonly kind: 'detached' }>,
  sequence: number,
  cancelled: boolean,
  usage?: RetainedTurnResult['usage'],
): RuntimeEventEnvelope {
  const timestamp = new Date().toISOString()
  const failed = outcome.kind === 'failed'
  const reason = cancelled
    ? 'Interactive agent stopped'
    : failed
      ? outcome.message
      : outcome.exitCode === undefined
        ? 'Interactive agent exited'
        : `Interactive agent exited with code ${outcome.exitCode}`
  return {
    runId,
    eventId: `${runId}:interactive:${handle.ref.incarnationId}:final`,
    sequence,
    cursor: interactiveCursor(runId, handle, sequence),
    occurredAt: timestamp,
    receivedAt: timestamp,
    event: {
      type: 'final',
      task: { id: runId, intent: 'Run the retained Tangle interactive agent' },
      status: cancelled ? 'cancelled' : failed ? 'failed' : 'completed',
      reason,
      text: '',
      metadata: usageMetadata(prepared.model, usage),
      ...(failed ? { error: { kind: 'backend', message: outcome.message } } : {}),
      timestamp,
    },
  }
}

/** A session's usage as a stop's acknowledgement carries it; undefined when none was reported. */
export function stoppedSessionUsage(usage: RetainedTurnResult['usage']): TurnUsage | undefined {
  if (usage === undefined) return undefined
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    ...(usage.tokensKnown === false ? { tokensKnown: false as const } : {}),
    ...(usage.reasoningTokens === undefined ? {} : { reasoning: usage.reasoningTokens }),
    ...(usage.cost === undefined ? { usdKnown: false as const } : { costUsd: usage.cost }),
  }
}

/** Tokens and cost are known only when the provider reported them for the whole session. */
function usageMetadata(model: string, usage: RetainedTurnResult['usage']): Record<string, unknown> {
  if (usage === undefined) return { model, tokensKnown: false, usdKnown: false }
  return {
    model,
    tokenUsage: {
      input: usage.inputTokens,
      output: usage.outputTokens,
      ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
    },
    ...(usage.tokensKnown === false ? { tokensKnown: false } : {}),
    ...(usage.cost === undefined ? { usdKnown: false } : { costUsd: usage.cost }),
  }
}

function interactiveCursorPrefix(runId: string, handle: RetainedInteractiveRunHandle): string {
  return `${runId}:interactive:${handle.ref.incarnationId}:`
}

function interactiveCursor(
  runId: string,
  handle: RetainedInteractiveRunHandle,
  sequence: number,
): string {
  return `${interactiveCursorPrefix(runId, handle)}${sequence}`
}
