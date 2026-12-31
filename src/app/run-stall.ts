import { durationText } from '../domain/duration-text.js'
import type { RunRecord } from '../domain/entities.js'
import { DEFAULT_DISPATCH_LIMIT_MS, type ExecutionPort } from '../ports/execution.js'

/**
 * Silence that makes Braid ask the provider whether the stream is still alive.
 * The sidecar's heartbeats are not events, so a dead connection can look healthy for hours;
 * only ingested events count as activity. A quiet long tool call also reaches this bound, which
 * is why the provider's own status is read before anything is aborted: a running run is simply
 * replayed from its cursor. The bound sits far below agent-runtime's 8-minute observation idle
 * limit, and two minutes after the provider run ends Braid must no longer say `streaming`.
 */
export const DEFAULT_STREAM_IDLE_MS = 45_000
/** A status read that outlives this deadline is unanswered; it is asked again before giving up. */
export const DEFAULT_STATUS_TIMEOUT_MS = 15_000

/**
 * Once the provider reports its run ended, the stream's next item is the run's exact result.
 * A provider may build it by reading the whole run again (the CLI Bridge provider 2.0.40 replays
 * every event since the first, 17 s for 10,255 events under load on 2026-12-15), and the retained
 * adapter bounds that read itself at 60 s. This bound only ends a stream that never yields again,
 * so it sits above the adapter's: the adapter's own timeout is the cause a person reads.
 */
export const DEFAULT_RESULT_IDLE_MS = 75_000

/**
 * Silence after which Braid says that the runner has gone quiet, on a run whose provider still
 * reports it live. It does not end the run: from here a hung runner looks the same as one that is
 * busy and says nothing (Claude Code 2.1.358 prints no event while it writes one long answer), and
 * a run called failed while its process lives sends the next message into a second session beside
 * it. The run stays open, its messages wait, and each shows this reason. The silence is measured
 * on the idle bound's clock, from the last provider event Braid received; a run inside a tool call
 * it started waits `DEFAULT_TOOL_SILENCE_LIMIT_MS` instead.
 */
export const DEFAULT_SILENCE_LIMIT_MS = 300_000

/**
 * That silence while a tool call the runner started has not returned. A build or a test suite with
 * buffered output sends nothing until it ends, so its quiet is worth a word only much later.
 */
export const DEFAULT_TOOL_SILENCE_LIMIT_MS = 3_600_000

/**
 * That silence after which a waiting message ends the run, when no tool call runs, no background
 * work holds the run and no question is open (run-hung-stop.ts). An hour is far past any single
 * answer, so a runner that is only busy keeps its run; one that hangs costs the conversation an
 * hour at most, not the time until a person looks.
 */
export const DEFAULT_HUNG_LIMIT_MS = 3_600_000

export const STALLED = Symbol('stalled')

export function streamIdleMs(execution: ExecutionPort): number {
  return execution.streamIdleMs ?? DEFAULT_STREAM_IDLE_MS
}

export function statusTimeoutMs(execution: ExecutionPort): number {
  return execution.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS
}

export function dispatchLimitMs(execution: ExecutionPort): number {
  return execution.dispatchLimitMs ?? DEFAULT_DISPATCH_LIMIT_MS
}

export function resultIdleMs(execution: ExecutionPort): number {
  return Math.max(execution.resultIdleMs ?? DEFAULT_RESULT_IDLE_MS, streamIdleMs(execution))
}

export function silenceLimitMs(execution: ExecutionPort): number {
  return execution.silenceLimitMs ?? DEFAULT_SILENCE_LIMIT_MS
}

export function toolSilenceLimitMs(execution: ExecutionPort): number {
  return execution.toolSilenceLimitMs ?? DEFAULT_TOOL_SILENCE_LIMIT_MS
}

export function hungLimitMs(execution: ExecutionPort): number {
  return execution.hungLimitMs ?? DEFAULT_HUNG_LIMIT_MS
}

/** The silence that needs no word: the tool limit while a tool call the runner started runs. */
export function silenceLimitFor(execution: ExecutionPort, runningTool?: string): number {
  return runningTool === undefined ? silenceLimitMs(execution) : toolSilenceLimitMs(execution)
}

/** What a person reads on a run whose runner has gone quiet while its provider keeps it live. */
export function silentRunnerReason(
  limitMs: number,
  providerStatus?: string,
  runningTool?: string,
): string {
  const during = runningTool === undefined ? '' : ` while its ${runningTool} tool call runs`
  const silence = `the runner has sent nothing for ${durationText(limitMs)}${during}`
  return providerStatus === undefined
    ? silence
    : `${silence}; its provider still reports the run as ${providerStatus}`
}

/** What a person reads on a run Braid stopped, or asked its provider to stop at `askedAt`. */
export function hungRunnerReason(
  limitMs: number,
  askedAt: string | undefined,
  confirmed: boolean,
): string {
  const at = askedAt === undefined ? '' : ` at ${askedAt.slice(11, 16)} UTC`
  const silence = `the runner sent nothing for ${durationText(limitMs)} or more while a message waited`
  return confirmed
    ? `${silence}, so Braid stopped it${at}`
    : `${silence}; Braid asked its provider to stop it${at}, and the provider has not confirmed that it stopped`
}

/** Settles with the promise, or with `STALLED` once `ms` pass; the timer never outlives either. */
export async function withinDeadline<T>(
  promise: PromiseLike<T> | T,
  ms: number,
): Promise<T | typeof STALLED> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof STALLED>((resolve) => {
    timer = setTimeout(() => resolve(STALLED), ms)
  })
  const pending = Promise.resolve(promise)
  // A promise abandoned at its deadline may still reject later.
  pending.catch(() => undefined)
  try {
    return await Promise.race([pending, deadline])
  } finally {
    clearTimeout(timer)
  }
}

export type PumpOutcome = 'ended' | 'stopped' | 'stalled'

/**
 * Starts the idle bound for the wait on the next event. Provisioning and dispatch precede it and
 * report their own failures; the bound starts once the provider run exists (its admission is
 * committed) or the first event has arrived, whichever is first, even mid-wait.
 */
export class IdleArm {
  #armed = false
  #settledMs: number | undefined
  #release!: () => void
  readonly whenArmed = new Promise<void>((resolve) => {
    this.#release = resolve
  })
  get armed(): boolean {
    return this.#armed
  }
  arm(): void {
    this.#armed = true
    this.#release()
  }

  /**
   * The provider reported the run ended, so the stream now reads its exact result: from here the
   * wait for the next item is bounded by `ms`, not by the stream idle bound.
   */
  settle(ms: number): void {
    this.#settledMs = ms
    this.arm()
  }

  get settled(): boolean {
    return this.#settledMs !== undefined
  }

  boundFor(idleMs: number): number {
    return this.#settledMs ?? idleMs
  }
}

/**
 * Feed an async stream to `handle`, with the idle bound on both the next event and the
 * handler (an ingest that never commits is silence too). The timers belong to this function,
 * not to the stream's await chain, so a reader that never settles cannot hold the run open.
 */
export async function pumpWithIdleBound<T>(
  stream: AsyncIterable<T>,
  idleMs: number,
  arm: IdleArm,
  handle: (item: T) => Promise<'continue' | 'stop'> | 'continue' | 'stop',
): Promise<PumpOutcome> {
  const iterator = stream[Symbol.asyncIterator]()
  let settled = false
  try {
    for (;;) {
      const next = await nextWithin(iterator.next(), idleMs, arm)
      if (next === STALLED) return 'stalled'
      if (next.done) {
        settled = true
        return 'ended'
      }
      const handled = await withinDeadline(handle(next.value), idleMs)
      if (handled === STALLED) return 'stalled'
      if (handled === 'stop') return 'stopped'
    }
  } finally {
    // A hung reader never settles its return; the abandoned call must not become a rejection.
    if (!settled) void Promise.resolve(iterator.return?.()).catch(() => undefined)
  }
}

async function nextWithin<T>(
  pending: Promise<T>,
  idleMs: number,
  arm: IdleArm,
): Promise<T | typeof STALLED> {
  pending.catch(() => undefined)
  if (arm.armed) return withinDeadline(pending, arm.boundFor(idleMs))
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const deadline = arm.whenArmed.then<T | typeof STALLED>(() => {
    // The first event may finish this wait before its handler arms the stream.
    if (settled) return pending
    return new Promise<typeof STALLED>((resolve) => {
      timer = setTimeout(() => resolve(STALLED), arm.boundFor(idleMs))
    })
  })
  try {
    return await Promise.race([pending, deadline])
  } finally {
    settled = true
    clearTimeout(timer)
  }
}

const ENDING_STATUSES: ReadonlySet<unknown> = new Set(['completed', 'failed', 'cancelled'])

/** A provider status that ends its run: the stream's next item is the run's exact result. */
export function endsProviderRun(event: { readonly type: string }): boolean {
  return event.type === 'status' && ENDING_STATUSES.has((event as { status?: unknown }).status)
}

/**
 * The provider has not confirmed that it has this message: Braid recorded that it was about to
 * send it, and no run of the provider's. Recovery looks for that run and may send the message
 * again, which the adapter bounds itself, so the stream idle bound starts only after it.
 */
export function awaitsDispatch(run: RunRecord): boolean {
  if (run.controlRef !== undefined) return false
  const admission = run.retainedAdmission
  return admission === undefined
    ? run.receipt.nativeContextBoundaryProof !== undefined
    : admission.phase !== 'dispatched' && admission.phase !== 'interactive_started'
}

export function stallDetail(execution: ExecutionPort): string {
  return `no provider events for ${Math.round(streamIdleMs(execution) / 1000)} seconds`
}
