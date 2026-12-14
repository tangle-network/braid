import type {
  AgentEnvironmentProvider,
  AgentInteractiveSessionRef,
  RuntimeEventEnvelope as ProviderEventEnvelope,
} from '@tangle-network/agent-interface'
import type { RetainedRunHandle } from '@tangle-network/agent-runtime/kernel'
import { reconnectRetainedRun } from '@tangle-network/agent-runtime/kernel'
import { safePublicIdentifier } from '../../domain/provider-values.js'
import { redactSensitiveText } from '../../domain/redaction.js'
import type { BraidRuntimeEvent, RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import type {
  BraidTerminalAttentionEvent,
  TerminalAttentionReason,
  TerminalAttentionState,
} from '../../domain/terminal-attention.js'
import type { RetainedTurnResult } from './retained-execution-contract.js'

/** Provider replay point of the last observer event Braid journaled. */
export interface InteractiveObserverPoint {
  readonly cursor: string
  readonly sequence: number
}

export interface InteractiveSessionObserverOptions {
  readonly runId: string
  readonly provider: AgentEnvironmentProvider
  readonly ref: AgentInteractiveSessionRef
  readonly after?: InteractiveObserverPoint
  /** True once the provider reports the terminal process exited; a failed read counts as running. */
  readonly exited: () => Promise<boolean>
  /**
   * Waits before each further read of a stream that ended while the process still runs. A stream
   * that keeps failing is given up after the last wait; one that only ends empty is read again at
   * the last wait for as long as the process runs.
   */
  readonly retryDelaysMs?: readonly number[]
  /** Longest wait for the stream to end once the process has exited. */
  readonly tailMs?: number
  /** Longest wait for the session's result once the process has exited. */
  readonly resultMs?: number
}

export const OBSERVER_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 5_000, 15_000, 30_000]
export const OBSERVER_TAIL_MS = 2_000
export const OBSERVER_RESULT_MS = 3_000
const HIGH_WATER = 256
/** The status detail a provider sets while the runner waits for its user. */
const WAITING_FOR_INPUT = 'waiting-for-input'

/**
 * Reads what a provider observed beside one native terminal session.
 *
 * The terminal passes the runner's own bytes through. This reader follows the canonical events the
 * provider derives from that runner, on the session's existing event stream for the terminal's own
 * run reference, so Braid journals a transcript, tool calls and a waiting state without parsing any
 * runner output. A provider that serves no such stream leaves the terminal working and this reader
 * empty.
 */
export class InteractiveSessionObserver {
  readonly #options: InteractiveSessionObserverOptions
  readonly #abort = new AbortController()
  /** Ends a wait between reads once the process has exited, so the last read starts at once. */
  readonly #exited = new AbortController()
  readonly #buffer: RuntimeEventEnvelope[] = []
  #retained: RetainedRunHandle | undefined
  #pump: Promise<void> | undefined
  #settled: Promise<void> | undefined
  #ended = false
  #wake: (() => void) | undefined
  #drained: (() => void) | undefined
  #failure: string | undefined
  #attention: TerminalAttentionState | undefined
  #usage: RetainedTurnResult['usage'] | undefined
  #observed = 0

  constructor(options: InteractiveSessionObserverOptions) {
    this.#options = options
  }

  /** Why the stream could not be read, when it never produced an event. */
  get failure(): string | undefined {
    return this.#observed === 0 ? this.#failure : undefined
  }

  /** The last state the provider reported; undefined until it reports one. */
  get attention(): TerminalAttentionState | undefined {
    return this.#attention
  }

  /** Usage the provider reported for the whole session; undefined when it reported none. */
  get usage(): RetainedTurnResult['usage'] | undefined {
    return this.#usage
  }

  /** True once the reader has stopped and every buffered event was taken. */
  get ended(): boolean {
    return this.#ended && this.#buffer.length === 0
  }

  start(): void {
    this.#pump ??= this.#run().finally(() => {
      this.#ended = true
      this.#wake?.()
    })
  }

  /** Settles once an event is buffered or the reader has stopped. */
  ready(): Promise<void> {
    if (this.#buffer.length > 0 || this.#ended) return Promise.resolve()
    return new Promise((resolve) => {
      this.#wake = () => {
        this.#wake = undefined
        resolve()
      }
    })
  }

  take(): RuntimeEventEnvelope[] {
    const taken = this.#buffer.splice(0)
    this.#drained?.()
    return taken
  }

  /**
   * Call once the process has exited and before its environment is released: waits a bounded time
   * for the provider to end the stream, then reads the session's usage. A second call returns the
   * first call's work.
   */
  settle(): Promise<void> {
    this.#settled ??= this.#settle()
    return this.#settled
  }

  stop(): void {
    this.#abort.abort(new DOMException('Terminal observer stopped', 'AbortError'))
    this.#drained?.()
  }

  async #settle(): Promise<void> {
    this.#exited.abort()
    if (this.#pump !== undefined)
      await bounded(this.#pump, this.#options.tailMs ?? OBSERVER_TAIL_MS)
    this.stop()
    const resultMs = this.#options.resultMs ?? OBSERVER_RESULT_MS
    try {
      // A reader that never read the stream still reads the result: the one a stop makes in a
      // process that does not follow the run, and a follow that resumed past the stream's end.
      const retained = this.#retained ?? (await bounded(this.#reconnect(), resultMs))
      if (retained === undefined || retained === null) return
      const result = await bounded(retained.result(), resultMs)
      this.#usage = result?.usage
    } catch {
      // A provider that keeps no result for a terminal session reports no usage.
    }
  }

  #reconnect(): Promise<RetainedRunHandle | null> {
    return reconnectRetainedRun({
      provider: this.#options.provider,
      controlRef: this.#options.ref.run,
    })
  }

  async #run(): Promise<void> {
    const signal = this.#abort.signal
    const delays = this.#options.retryDelaysMs ?? OBSERVER_RETRY_DELAYS_MS
    let after = this.#options.after
    // Consecutive reads that produced nothing, and how many of those failed.
    let quiet = 0
    let failed = 0
    while (!signal.aborted) {
      // A read that starts after the process exited is the last one.
      const last = this.#exited.signal.aborted
      let produced = false
      let broke = false
      try {
        const retained = await this.#reconnect()
        if (retained === null) {
          this.#failure = 'The terminal session environment no longer exists'
          return
        }
        this.#retained = retained
        for await (const envelope of retained.events({
          ...(after === undefined ? {} : { after }),
          signal,
        })) {
          const projected = projectObserverEvent(this.#options.runId, envelope)
          if (projected === undefined) {
            this.#failure = 'The terminal session reported an event without a usable identity'
            return
          }
          produced = true
          this.#observed += 1
          this.#failure = undefined
          after = { cursor: envelope.cursor ?? envelope.eventId, sequence: envelope.sequence }
          if (projected.event.type === 'braid.terminal.attention')
            this.#attention = projected.event.state
          this.#buffer.push(projected)
          this.#wake?.()
          if (this.#buffer.length >= HIGH_WATER) await this.#drain(signal)
        }
      } catch (error) {
        if (signal.aborted) return
        this.#failure = failureText(error)
        // A provider that broke the replay contract is not asked again for the same events.
        if (isContractFailure(error)) return
        broke = true
      }
      if (signal.aborted || last) return
      // The provider ends the stream when the process exits; a live process is read again.
      if (await this.#options.exited().catch(() => false)) return
      quiet = produced ? 0 : quiet + 1
      failed = produced || !broke ? 0 : failed + 1
      // A stream that failed at every step of the ladder is one this provider does not serve.
      if (failed > delays.length) return
      const delay = delays[Math.min(delays.length - 1, Math.max(0, quiet - 1))] ?? 0
      if (!(await pause(delay, signal, this.#exited.signal))) return
    }
  }

  #drain(signal: AbortSignal): Promise<void> {
    if (this.#buffer.length < HIGH_WATER || signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      this.#drained = () => {
        this.#drained = undefined
        resolve()
      }
    })
  }
}

/** The Braid envelope for one provider event, or undefined when its identity cannot be journaled. */
export function projectObserverEvent(
  runId: string,
  envelope: ProviderEventEnvelope,
): RuntimeEventEnvelope | undefined {
  const cursor = envelope.cursor ?? envelope.eventId
  if (safePublicIdentifier(envelope.eventId) === undefined) return undefined
  if (safePublicIdentifier(cursor) === undefined) return undefined
  return {
    runId,
    eventId: envelope.eventId,
    // The execution observation holds the first position of every terminal session's journal.
    sequence: envelope.sequence + 1,
    cursor,
    ...(envelope.occurredAt === undefined ? {} : { occurredAt: envelope.occurredAt }),
    receivedAt: envelope.receivedAt,
    event: observedEvent(envelope.event, envelope.occurredAt ?? envelope.receivedAt),
  }
}

/**
 * Turn status and prompts become one attention event. On a terminal session a completed, failed
 * or cancelled status ends a turn and leaves the process at its own prompt; only the session's
 * status says the process exited. A prompt is answered inside the runner's terminal, so Braid
 * records that the runner waits and sends no interaction response.
 *
 * A provider also says the runner waits with the status detail `waiting-for-input`, between turns
 * or inside one, and marks its last status with the detail `exited`, `exited:<code>` or `stopped`.
 */
function observedEvent(
  event: ProviderEventEnvelope['event'],
  timestamp: string,
): BraidRuntimeEvent {
  const attention = (
    state: TerminalAttentionState,
    reason: TerminalAttentionReason,
  ): BraidTerminalAttentionEvent => ({ type: 'braid.terminal.attention', state, reason, timestamp })
  switch (event.type) {
    case 'interaction':
      return attention('waiting', 'prompt-shown')
    case 'interaction.cancel':
      return attention('working', 'prompt-closed')
    case 'status': {
      const detail = event.detail
      // The process is gone, so nothing waits for the user; the final event follows.
      if (detail === 'stopped' || detail === 'exited' || detail?.startsWith('exited:') === true)
        return attention('working', 'process-exited')
      switch (event.status) {
        case 'started':
        case 'processing':
          return detail === WAITING_FOR_INPUT
            ? attention('waiting', 'prompt-shown')
            : attention('working', 'turn-started')
        case 'completed':
          return attention('waiting', 'turn-completed')
        case 'failed':
          return attention('waiting', 'turn-failed')
        case 'cancelled':
          return attention('waiting', 'turn-cancelled')
        default:
          return event
      }
    }
    default:
      return event
  }
}

function isContractFailure(error: unknown): boolean {
  return (error as { readonly code?: unknown } | null)?.code === 'RETAINED_EVENT_STREAM_INVALID'
}

function failureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const text = redactSensitiveText(message).replace(/\s+/gu, ' ').trim()
  return text.length > 240 ? `${text.slice(0, 237)}...` : text
}

/** The promise's value, or undefined once `ms` passed without it. */
export async function bounded<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Waits `ms`, or less when `early` fires; false once `signal` aborted. */
function pause(ms: number, signal: AbortSignal, early: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (early.aborted) return Promise.resolve(true)
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      early.removeEventListener('abort', done)
      resolve(!signal.aborted)
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    early.addEventListener('abort', done, { once: true })
  })
}
