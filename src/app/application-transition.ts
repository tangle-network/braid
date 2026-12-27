import type { BraidEvent } from '../domain/events.js'
import type { BraidState } from '../domain/state.js'
import type { Clock } from '../ports/clock.js'
import {
  type ApplicationJournal,
  type CommitApplicationEventInput,
  commitApplicationEvent,
  commitApplicationEventsAsync,
} from './application-support.js'
import type { AppSubscriber } from './application-types.js'
import { readOnlyRefusal, storageUnavailable } from './application-guards.js'
import { AppError } from './errors.js'
import type { RunLedger } from './run-ledger.js'

export interface TransitionHost {
  readonly partTail?: CommitApplicationEventInput['partTail']
  readonly state: () => BraidState
  readonly setState: (state: BraidState) => void
  readonly journal: ApplicationJournal
  readonly clock: Clock
  readonly providerEventKeys: RunLedger
  readonly subscribers: ReadonlySet<AppSubscriber>
  readonly asynchronous: boolean
  readonly transitionTail: () => Promise<void>
  readonly setTransitionTail: (tail: Promise<void>) => void
  readonly storageFailure: () => unknown
  readonly markStorageFailure: (error: unknown) => void
  /** A read-only viewer refuses every write before it reaches the journal. */
  readonly readOnly?: boolean
}

export function commitEvent(host: TransitionHost, event: BraidEvent): void {
  commitEventInternal(host, event, false)
}

/**
 * Commits the one event needed to describe an uncertain external outcome.
 *
 * A failed journal write remains a fail-closed application state, but the
 * terminal event gets one explicit retry so the journal can record whether
 * the provider outcome is unknown.
 */
export function commitEventRecovery(host: TransitionHost, event: BraidEvent): void {
  commitEventInternal(host, event, true)
}

function commitEventInternal(host: TransitionHost, event: BraidEvent, recovery: boolean): void {
  if (host.readOnly === true) throw readOnlyRefusal()
  if (!recovery && host.storageFailure() !== undefined)
    throw storageUnavailable(host.storageFailure())
  if (host.asynchronous) {
    void commitEventsInternal(host, [event], recovery).catch(() => undefined)
    return
  }
  try {
    commitApplicationEvent({
      state: host.state(),
      event,
      journal: host.journal,
      clock: host.clock,
      providerEventKeys: host.providerEventKeys,
      publishState: host.setState,
      subscribers: host.subscribers,
      partTail: host.partTail,
    })
  } catch (error) {
    host.markStorageFailure(error)
    throw error
  }
}

export function commitEventAndWait(host: TransitionHost, event: BraidEvent): Promise<void> {
  return commitEventsInternal(host, [event], false).then(() => undefined)
}

export function commitEventAndWaitRecovery(host: TransitionHost, event: BraidEvent): Promise<void> {
  return commitEventsInternal(host, [event], true).then(() => undefined)
}

export function commitEventsAndWaitAtRevision(
  host: TransitionHost,
  events: readonly BraidEvent[],
  expectedRevision?: number,
): Promise<void> {
  if (events.length === 0) return Promise.resolve()
  assertExpectedRevision(host.state(), expectedRevision)
  return commitEventsInternal(host, events, false, expectedRevision).then(() => undefined)
}

/**
 * Commits events as one transition only while `admit` holds on the state they apply to, which
 * includes every transition queued before them and every one another Braid process journaled.
 * A reconciliation reads a run's status, then commits: this keeps that read from going stale.
 */
export function commitEventsAndWaitWhen(
  host: TransitionHost,
  events: readonly BraidEvent[],
  admit?: (state: BraidState) => boolean,
): Promise<boolean> {
  if (events.length === 0) return Promise.resolve(true)
  return commitEventsInternal(host, events, false, undefined, admit)
}

function assertExpectedRevision(state: BraidState, expectedRevision: number | undefined): void {
  if (expectedRevision === undefined) return
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new AppError(
      'INVALID_EXPECTED_REVISION',
      'expectedRevision must be a non-negative integer',
    )
  }
  if (state.revision !== expectedRevision) {
    throw new AppError(
      'STALE_REVISION',
      `The application changed at revision ${state.revision}; expected ${expectedRevision}`,
    )
  }
}

function isRevisionError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    (error.code === 'STALE_REVISION' || error.code === 'INVALID_EXPECTED_REVISION')
  )
}

function commitEventsInternal(
  host: TransitionHost,
  events: readonly BraidEvent[],
  recovery: boolean,
  expectedRevision?: number,
  admit?: (state: BraidState) => boolean,
): Promise<boolean> {
  if (host.readOnly === true) return Promise.reject(readOnlyRefusal())
  if (!host.asynchronous) {
    if (admit !== undefined && !admit(host.state())) return Promise.resolve(false)
    for (const event of events) {
      if (recovery) commitEventRecovery(host, event)
      else commitEvent(host, event)
    }
    return Promise.resolve(true)
  }
  const predecessor = recovery
    ? host.transitionTail().catch(() => undefined)
    : host.transitionTail()
  const task = predecessor.then(async () => {
    const failure = host.storageFailure()
    if (!recovery && failure !== undefined) throw failure
    const result = await commitApplicationEventsAsync(
      {
        state: host.state(),
        journal: host.journal,
        clock: host.clock,
        providerEventKeys: host.providerEventKeys,
        publishState: host.setState,
        subscribers: host.subscribers,
        partTail: host.partTail,
      },
      events,
      (state) => assertExpectedRevision(state, expectedRevision),
      admit,
    )
    return result.committed
  })
  const next = task.then(
    () => undefined,
    (error: unknown) => {
      if (!isRevisionError(error)) host.markStorageFailure(error)
    },
  )
  host.setTransitionTail(next)
  return task
}
