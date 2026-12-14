import type { BraidApplication } from '../app/application.js'
import { isNativeTerminalRun } from '../domain/attention.js'
import type { BraidRun, BraidState } from '../domain/state.js'
import type { NativeInteractiveExecutionControl } from '../ports/native-interactive-execution.js'

interface WatchedApplication {
  readonly app: Pick<BraidApplication, 'ingestRuntimeEvent' | 'state' | 'subscribe'>
  readonly nativeInteractive?: Pick<NativeInteractiveExecutionControl, 'detachedReader'>
}

export interface DetachedTerminalWatch {
  /** Ends every read and waits until each has let go of its provider. */
  dispose(): Promise<void>
}

/**
 * Keeps the journal of a native terminal session current after its user leaves it with Ctrl+].
 *
 * Detaching ends the follow: the run reads "running remotely", Ctrl+C in Braid never touches it
 * and quitting never waits for it. None of that changes here. While the run stays detached and
 * this process still holds its terminal, one read of the provider's stream journals what the
 * runner goes on to do, so "waiting for you" is true for the sessions a person walks away from.
 * The read follows the journal's own state: it starts when a run becomes detached and ends when
 * the run is attached, stopped or settled, and when Braid quits. A run detached by an earlier
 * process is not read; its journal resumes after its last event when its user attaches.
 */
export function watchDetachedTerminalRuns(options: {
  readonly current: () => WatchedApplication
  /** Calls back when the application behind `current` may have been replaced. */
  readonly onReplaced?: (listener: () => void) => () => void
}): DetachedTerminalWatch {
  const reads = new Map<string, { readonly stop: AbortController; readonly done: Promise<void> }>()
  /** Runs read once since they were detached: a stream that ended is not opened again. */
  const read = new Set<string>()
  let bound: WatchedApplication | undefined
  let latest: BraidState | undefined
  let unsubscribe: () => void = () => undefined
  let disposed = false

  const watch = (watched: WatchedApplication, run: BraidRun): void => {
    const reader = watched.nativeInteractive?.detachedReader?.(run.id)
    if (reader === undefined) return
    read.add(run.id)
    const stop = new AbortController()
    const from = {
      ...(run.lastCursor === undefined ? {} : { after: run.lastCursor }),
      afterSequence: run.lastProviderSequence,
    }
    const done = (async () => {
      try {
        for await (const envelope of reader(from, stop.signal)) {
          const now = latest?.runs.find((candidate) => candidate.id === run.id)
          if (stop.signal.aborted || now?.status !== 'detached') return
          const expected = now.lastProviderSequence + 1
          // Already journaled, by this read or by the follow before it.
          if (envelope.sequence < expected) continue
          // A gap is recovered by the follow that attaches, which may ask the provider again.
          if ((envelope.coversFrom ?? envelope.sequence) > expected) return
          await watched.app.ingestRuntimeEvent(envelope)
        }
      } catch {
        // What this read could not journal stays with the provider for the next follow.
      } finally {
        if (reads.get(run.id)?.stop === stop) reads.delete(run.id)
      }
    })()
    reads.set(run.id, { stop, done })
  }

  const sync = (watched: WatchedApplication, state: BraidState): void => {
    if (disposed || watched !== bound) return
    latest = state
    for (const run of state.runs) {
      if (run.status === 'detached' && isNativeTerminalRun(run)) {
        if (!read.has(run.id)) watch(watched, run)
      } else if (read.delete(run.id)) reads.get(run.id)?.stop.abort()
    }
  }

  const bind = (): void => {
    if (disposed) return
    const next = options.current()
    if (bound?.app === next.app) return
    // The reads of a replaced application end with it.
    unsubscribe()
    for (const { stop } of reads.values()) stop.abort()
    read.clear()
    bound = next
    unsubscribe = next.app.subscribe((state) => sync(next, state))
    sync(next, next.app.state())
  }

  const unwatch = options.onReplaced?.(bind) ?? (() => undefined)
  bind()
  return {
    async dispose() {
      disposed = true
      unwatch()
      unsubscribe()
      const ending = [...reads.values()]
      for (const { stop } of ending) stop.abort()
      await Promise.all(ending.map(({ done }) => done))
    },
  }
}
