import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface'
import type { RetainedInteractiveRunHandle } from '@tangle-network/agent-runtime/kernel'
import type { RuntimeEventEnvelope } from '../../domain/runtime-events.js'
import {
  bounded,
  type InteractiveObserverPoint,
  InteractiveSessionObserver,
} from './tangle-retained-interactive-observer.js'

/**
 * How long a follow or a stop waits for a detached run's read to let go. The read stops reading
 * its provider at once; the wait only covers a consumer that is slow to come back for it.
 */
export const DETACHED_READ_CLOSE_MS = 2_000

interface DetachedRead {
  readonly replaced: AbortController
  readonly closed: Promise<void>
}

/**
 * The reads of terminal sessions nothing follows, one per run.
 *
 * A read journals what the provider observes beside a detached run and leaves the run detached:
 * each event is marked as read while detached, nothing here holds the terminal rendezvous, and
 * the process's exit is left for the follow that attaches. It ends when its caller aborts, when a
 * follow or a stop takes the run, or when the provider closes the stream.
 */
export class DetachedRunReads {
  readonly #reads = new Map<string, DetachedRead>()

  has(runId: string): boolean {
    return this.#reads.has(runId)
  }

  async *read(input: {
    readonly runId: string
    readonly provider: AgentEnvironmentProvider
    readonly handle: RetainedInteractiveRunHandle
    /** The journal's end; undefined before the provider observed anything. */
    readonly after: InteractiveObserverPoint | undefined
    readonly signal: AbortSignal
  }): AsyncGenerator<RuntimeEventEnvelope> {
    const { runId, handle, signal } = input
    if (signal.aborted || this.#reads.has(runId)) return
    const replaced = new AbortController()
    let release: () => void = () => undefined
    const read: DetachedRead = {
      replaced,
      closed: new Promise<void>((resolve) => {
        release = resolve
      }),
    }
    this.#reads.set(runId, read)
    const observer = new InteractiveSessionObserver({
      runId,
      provider: input.provider,
      ref: handle.ref,
      ...(input.after === undefined ? {} : { after: input.after }),
      exited: async () => (await handle.status()).state === 'exited',
    })
    const ending = AbortSignal.any([signal, replaced.signal])
    // The provider is read no further from the moment the read is told to end, whether or not
    // its consumer comes back for the next event.
    const stop = (): void => observer.stop()
    ending.addEventListener('abort', stop, { once: true })
    const ended = new Promise<void>((resolve) => {
      ending.addEventListener('abort', () => resolve(), { once: true })
    })
    try {
      observer.start()
      for (;;) {
        await Promise.race([observer.ready(), ended])
        if (ending.aborted) return
        for (const envelope of observer.take()) {
          const marked = detachedEnvelope(envelope)
          // The follow that attaches journals it, from the journal's own end.
          if (marked === undefined) return
          yield marked
          if (ending.aborted) return
        }
        if (observer.ended) return
      }
    } finally {
      ending.removeEventListener('abort', stop)
      observer.stop()
      if (this.#reads.get(runId) === read) this.#reads.delete(runId)
      release()
    }
  }

  /** Ends a run's read and waits, within a bound, until it has let go. */
  async end(runId: string): Promise<void> {
    const read = this.#reads.get(runId)
    if (read === undefined) return
    read.replaced.abort()
    await bounded(read.closed, DETACHED_READ_CLOSE_MS)
  }

  /** Ends a run's read without waiting for it. */
  abort(runId: string): void {
    this.#reads.get(runId)?.replaced.abort()
  }
}

/**
 * What a detached read may journal: the event as observed, with what the runner does marked as
 * read while detached. Undefined for a status that would say the run itself changed, which only
 * a follow may record.
 */
function detachedEnvelope(envelope: RuntimeEventEnvelope): RuntimeEventEnvelope | undefined {
  if (envelope.event.type === 'status') return undefined
  if (envelope.event.type !== 'braid.terminal.attention') return envelope
  return { ...envelope, event: { ...envelope.event, detached: true } }
}
