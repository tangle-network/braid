import { durationText } from '../../domain/duration-text.js'
import {
  DEFAULT_DISPATCH_LIMIT_MS,
  type RetainedRunAdmissionRecorder,
} from '../../ports/execution.js'

/**
 * Bounds one attempt to give a provider a message, because the provider's own requests carry no
 * limit: a connection can stay open and never answer. The attempt is left, not aborted. A provider
 * takes an aborted dispatch for a cancel and stops the run it may have started, while recovery
 * means to find that run.
 */
export class DispatchLimit {
  readonly #ms: number
  readonly #expired = Promise.withResolvers<never>()
  #timer: ReturnType<typeof setTimeout> | undefined
  #stopped = false
  #left = false

  constructor(ms = DEFAULT_DISPATCH_LIMIT_MS) {
    this.#ms = ms
    this.#expired.promise.catch(() => undefined)
  }

  /** The attempt ran out of time, and whoever waited for it went on without it. */
  get left(): boolean {
    return this.#left
  }

  start(): void {
    if (this.#stopped) return
    this.#timer ??= setTimeout(() => {
      this.#left = true
      const limit = durationText(this.#ms)
      this.#expired.reject(new Error(`the connection did not answer this message in ${limit}`))
    }, this.#ms)
  }

  /** The provider answered one step, so the next one has the whole time again. */
  renew(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.start()
  }

  /** Starts once the environment is recorded: creating it has its own bounds, the send has none. */
  onAdmission(record: RetainedRunAdmissionRecorder): RetainedRunAdmissionRecorder {
    return async (admission) => {
      await record(admission)
      if (admission.phase === 'environment') this.start()
    }
  }

  wait<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.#expired.promise])
  }

  stop(): void {
    this.#stopped = true
    clearTimeout(this.#timer)
  }
}

interface AttemptControls {
  readonly signal?: AbortSignal
  readonly onRetainedAdmission?: RetainedRunAdmissionRecorder
}

/**
 * Bounds one attempt to start or find a terminal session. Each step the provider has to answer,
 * the environment and then the runner, may take the whole limit, so a slow start goes on.
 *
 * An attempt that was left can still get its answer later, when another attempt holds the same
 * session. Its records are refused then, so it goes no further. An abort of the run no longer
 * reaches it either, because Runtime answers that by destroying the environment.
 */
export async function withinDispatchLimit<T>(
  input: AttemptControls & { readonly dispatchLimitMs?: number },
  attempt: (own: AttemptControls & { readonly signal: AbortSignal }) => Promise<T>,
): Promise<T> {
  const limit = new DispatchLimit(input.dispatchLimitMs)
  const own = new AbortController()
  const { signal, onRetainedAdmission: record } = input
  const abort = () => own.abort(signal?.reason)
  if (signal?.aborted === true) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  limit.start()
  try {
    return await limit.wait(
      attempt({
        signal: own.signal,
        ...(record === undefined
          ? {}
          : {
              onRetainedAdmission: async (admission) => {
                if (limit.left) throw new Error('this start was given up before it was answered')
                await record(admission)
                limit.renew()
              },
            }),
      }),
    )
  } finally {
    limit.stop()
    signal?.removeEventListener('abort', abort)
  }
}
