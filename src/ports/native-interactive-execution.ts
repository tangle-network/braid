import type { RetainedInteractiveRunHandle } from '@tangle-network/agent-runtime/kernel'
import type { RuntimeEventEnvelope } from '../domain/runtime-events.js'

export type NativeInteractiveRunOutcome =
  | { readonly kind: 'detached' }
  | { readonly kind: 'exited'; readonly exitCode?: number; readonly exitSignal?: string }
  | { readonly kind: 'failed'; readonly message: string }

/** Where a detached run's journal ends: the reader resumes after it. */
export interface DetachedReadFrom {
  readonly after?: string
  readonly afterSequence?: number
}

/**
 * Reads what a provider observes beside a terminal session nothing follows. It ends when `signal`
 * aborts, when a follow or a stop takes the run, or when the provider closes the stream.
 */
export type DetachedRunReader = (
  from: DetachedReadFrom,
  signal: AbortSignal,
) => AsyncIterable<RuntimeEventEnvelope>

/** Rendezvous between Braid's durable run and the terminal-only native viewer. */
export interface NativeInteractiveExecutionControl {
  readonly delegation?: 'offer' | undefined
  waitForHandle(
    runId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RetainedInteractiveRunHandle>
  settle(runId: string, outcome: NativeInteractiveRunOutcome): void
  /** A detached run's reader, when an execution in this process holds the run's terminal. */
  detachedReader?(runId: string): DetachedRunReader | undefined
}
