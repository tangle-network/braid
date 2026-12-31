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

  constructor(ms = DEFAULT_DISPATCH_LIMIT_MS) {
    this.#ms = ms
    this.#expired.promise.catch(() => undefined)
  }

  start(): void {
    this.#timer ??= setTimeout(() => {
      const limit = durationText(this.#ms)
      this.#expired.reject(new Error(`the connection did not answer this message in ${limit}`))
    }, this.#ms)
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
    clearTimeout(this.#timer)
  }
}
