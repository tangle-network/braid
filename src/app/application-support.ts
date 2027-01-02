import { canonicalDigest } from '../domain/canonical.js'
import type { BraidEvent, BraidEventEnvelope } from '../domain/events.js'
import { providerEventKey } from '../domain/events.js'
import type { RunId } from '../domain/ids.js'
import { assertAnalysisRecord } from '../domain/invariants-run.js'
import type { RunAdmissionReceipt } from '../domain/receipts.js'
import { redactBraidEvent } from '../domain/redaction.js'
import { reduceEvent } from '../domain/reducer.js'
import { isSettled } from '../domain/settled-records.js'
import { usageSnapshotForRun } from '../domain/run-usage.js'
import { type BraidState, isLiveRunStatus } from '../domain/state.js'
import type { Clock } from '../ports/clock.js'
import type { EffectStoragePort, JournalPort } from '../ports/effect-storage.js'
import type { ControlAcknowledgement } from '../ports/execution.js'
import type {
  ExecutionRunPort,
  JournalWriter,
  RestartPort,
  StateReader,
} from './application-ports.js'
import type { AppSubscriber, SendReceipt } from './application-types.js'
import type { EffectDispatchResult, SerializedEffectCoordinator } from './effect-coordinator.js'
import { AppError } from './errors.js'
import {
  cancelRequestDigest,
  DEFAULT_CANCEL_REASON,
  keylessCancelReplayNotice,
  shutdownRequestDigest,
} from './operation-ledger.js'
import { snapshotFailure } from './provider-snapshot.js'
import { runtimeFailure } from './provider-values.js'
import { isTerminal } from './run-status.js'
import { commitWhile, whileRunStatus } from './run-guarded-commit.js'
import { RUN_EFFECT_KIND, runEffectRequest } from './run-admission.js'
import { executeRun } from './run-execution.js'
import type { RunExecutionSnapshot } from './run-execution-snapshot.js'
import type { RunLedger } from './run-ledger.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'

export interface ApplicationJournal {
  readonly all: () => readonly BraidEventEnvelope[]
  readonly loadEvents?: (input: {
    readonly runId?: RunId
  }) => Promise<readonly BraidEventEnvelope[]>
  readonly replay?: () => readonly BraidEventEnvelope[]
  readonly initialState?: () => BraidState | undefined
  readonly append: (
    envelope: BraidEventEnvelope,
  ) =>
    | undefined
    | { readonly appended?: boolean }
    | Promise<{ readonly appended?: boolean } | undefined>
  readonly appendWithState?: (
    envelope: BraidEventEnvelope,
    state: BraidState,
  ) => Promise<{ readonly appended?: boolean } | undefined>
  readonly asynchronous?: boolean
  /**
   * True when the journal will not record this event because the first terminal outcome already
   * closed its run. The event is then a no-op, decided before it is reduced: a late output event
   * would otherwise fail the reducer or the write and latch the application read-only.
   */
  readonly declines?: (event: BraidEvent) => boolean
  readonly envelope?: (state: BraidState, event: BraidEvent) => BraidEventEnvelope
  readonly flush?: () => Promise<void>
  readonly withTransition?: JournalPort['withTransition']
  readonly runOwnership?: JournalPort['runOwnership']
  readonly close?: () => Promise<void>
}

export function startApplicationRun(input: {
  readonly effects: SerializedEffectCoordinator
  readonly journal: ApplicationJournal
  readonly context: ExecutionRunPort
  readonly runInput: RunExecutionSnapshot
  readonly admission: RunAdmissionReceipt
  readonly abort: AbortController
  readonly requestDigest: string
}): Promise<EffectDispatchResult> {
  if (input.journal.runOwnership?.claim(input.admission.runId) === false)
    throw new AppError('RUN_OWNED', 'Another live Braid process owns this run')
  const request = runEffectRequest(input.runInput)
  const handle = input.effects.start(
    {
      operationId: input.runInput.operationId,
      effectKind: RUN_EFFECT_KIND,
      request,
      requestDigest: input.requestDigest,
      serializationKey: `run:${input.admission.runId}:execution`,
      signal: input.abort.signal,
      metadata: { runId: input.admission.runId },
    },
    {
      dispatch: async () => {
        await input.context.flush()
        await executeRun(input.context, input.runInput, input.admission, input.abort)
        return runOutcome(input.context, input.admission.runId)
      },
    },
  )
  return handle.completion.then(async (record) => {
    try {
      await input.context.flush()
    } catch (error) {
      if (input.context.storageFailure?.() === undefined) throw error
      return { status: 'unknown' as const, detail: 'RUN_DURABILITY_UNKNOWN' }
    }
    return {
      status:
        record.status === 'pending' || record.status === 'conflict' ? 'unknown' : record.status,
      ...(record.detail === undefined ? {} : { detail: record.detail }),
    }
  })
}

function runOutcome(context: StateReader, runId: string): EffectDispatchResult {
  const run = context.currentState().runs.find((candidate) => candidate.id === runId)
  if (!run) return { status: 'unknown', detail: 'RUN_STATE_MISSING' }
  if (run.status === 'completed') return { status: 'terminal', detail: 'completed' }
  if (run.status === 'unknown') return { status: 'unknown', detail: run.error ?? 'unknown' }
  if (run.status === 'failed') return { status: 'failed', detail: 'failed' }
  if (run.status === 'aborted' || run.status === 'cancelled')
    return { status: 'failed', detail: run.status }
  return { status: 'unknown', detail: 'RUN_NOT_TERMINAL' }
}

export interface RestoreOperationsTarget {
  readonly canRestoreReasonFingerprint: boolean
  readonly state: () => BraidState
  readonly ledger: RunLedger
}

export function restoreApplicationOperations(
  events: readonly BraidEventEnvelope[],
  target: RestoreOperationsTarget,
): void {
  const acknowledgements = new Map<string, ControlAcknowledgement>()
  const restoredControlRequests = new Set<string>()
  for (const operation of target.state().operations) {
    if (operation.kind !== 'cancel-run' || operation.target?.kind !== 'run') continue
    const run = target.state().runs.find((candidate) => candidate.id === operation.target?.id)
    if (run === undefined) continue
    const storedOutcome = operation.result?.outcome
    const outcome =
      storedOutcome === 'accepted' ||
      storedOutcome === 'already-applied' ||
      storedOutcome === 'rejected' ||
      storedOutcome === 'unknown'
        ? storedOutcome
        : operation.status === 'terminal'
          ? 'already-applied'
          : operation.status === 'acknowledged'
            ? 'accepted'
            : operation.status === 'failed'
              ? 'rejected'
              : 'unknown'
    const detail = operation.result?.detail
    target.ledger.setControl(operation.id, {
      digest: operation.requestDigest,
      ...(operation.cancelReasonComparisonUnavailable
        ? { replayNotice: keylessCancelReplayNotice(outcome) }
        : {}),
      ...(target.canRestoreReasonFingerprint && operation.cancelReasonFingerprint !== undefined
        ? { reasonFingerprint: operation.cancelReasonFingerprint }
        : {}),
      runId: run.id,
      control: 'cancel',
      acknowledgement: Promise.resolve({
        operationId: operation.id,
        outcome,
        ...(typeof detail === 'string' ? { detail } : {}),
      }),
      completion: Promise.resolve(target.state()),
      ...(run.providerSessionId === undefined ? {} : { providerSessionId: run.providerSessionId }),
    })
  }
  for (const envelope of events) {
    const event = envelope.event
    if (event.kind === 'run.requested' && event.receipt) {
      const run = target.state().runs.find((candidate) => candidate.id === event.runId)
      if (run) {
        target.ledger.setOperation({
          digest:
            event.requestDigest ??
            canonicalDigest({
              command: 'send',
              conversationId: event.receipt.conversationId,
              branchId: event.receipt.branchId,
              text: event.text,
              profile: event.receipt.requested.profile,
              connectionId: event.receipt.requested.connectionId ?? null,
              ...(event.receipt.requested.mode === undefined
                ? {}
                : { mode: event.receipt.requested.mode }),
              ...(event.receipt.requested.interactions === undefined
                ? {}
                : { interactions: event.receipt.requested.interactions }),
            }),
          runId: run.id,
          admission: event.receipt,
          completion: Promise.resolve(),
        })
        if (isLiveRunStatus(run.status)) target.ledger.setAbort(run.id, new AbortController())
      }
    } else if (event.kind === 'run.cancel.requested') {
      // A modern control request precedes this compatibility event in the same batch.
      if (restoredControlRequests.has(event.operationId)) continue
      const restoredRun = target.state().runs.find((run) => run.id === event.runId)
      target.ledger.setControl(event.operationId, {
        digest: cancelRequestDigest(
          event.runId,
          event.reason ?? DEFAULT_CANCEL_REASON,
          restoredRun?.providerSessionId,
        ),
        runId: event.runId,
        control: 'cancel',
        acknowledgement: Promise.resolve({
          operationId: event.operationId,
          outcome: 'unknown',
          detail: 'Cancellation was requested before the provider acknowledged it',
        }),
        completion: Promise.resolve(target.state()),
        ...(restoredRun?.providerSessionId === undefined
          ? {}
          : { providerSessionId: restoredRun.providerSessionId }),
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      })
    } else if (event.kind === 'run.control.requested') {
      restoredControlRequests.add(event.operationId)
      const restoredRun = target.state().runs.find((run) => run.id === event.runId)
      const providerSessionId =
        event.binding === undefined
          ? restoredRun?.providerSessionId
          : event.binding.providerSessionId
      const digest =
        event.binding !== undefined
          ? event.digest
          : event.control === 'cancel'
            ? cancelRequestDigest(
                event.runId,
                event.reason ?? DEFAULT_CANCEL_REASON,
                providerSessionId,
              )
            : event.digest
      target.ledger.setControl(event.operationId, {
        digest,
        runId: event.runId,
        control: event.control,
        ...(event.control === 'cancel' && event.reasonComparisonUnavailable
          ? { replayNotice: keylessCancelReplayNotice('unknown') }
          : {}),
        ...(target.canRestoreReasonFingerprint && event.reasonFingerprint !== undefined
          ? { reasonFingerprint: event.reasonFingerprint }
          : {}),
        acknowledgement: Promise.resolve({
          operationId: event.operationId,
          outcome: 'unknown',
          detail: 'Control acknowledgement requires provider reconciliation',
        }),
        completion: Promise.resolve(target.state()),
        ...(providerSessionId === undefined ? {} : { providerSessionId }),
        ...(event.binding?.cursor === undefined ? {} : { cursor: event.binding.cursor }),
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      })
    } else if (event.kind === 'application.shutdown.requested') {
      target.ledger.setShutdown(event.operationId, {
        digest: shutdownRequestDigest(),
        completion: Promise.resolve(target.state()),
      })
    } else if (event.kind === 'run.control.acknowledged') {
      acknowledgements.set(event.operationId, {
        operationId: event.operationId,
        outcome: event.outcome,
        ...(event.detail === undefined ? {} : { detail: event.detail }),
      })
    }
  }
  for (const [operationId, acknowledgement] of acknowledgements) {
    const record = target.ledger.getControl(operationId)
    if (record) {
      target.ledger.setControl(operationId, {
        ...record,
        ...(record.replayNotice === undefined
          ? {}
          : { replayNotice: keylessCancelReplayNotice(acknowledgement.outcome) }),
        acknowledgement: Promise.resolve(acknowledgement),
      })
    }
  }
}

/** Reconciles claimed live runs and returns the ones still live that replay can re-attach. */
export async function reconcileRestartRun(
  context: RestartPort,
  claim: (runId: string) => boolean = () => true,
): Promise<readonly string[]> {
  const runIds = context
    .currentState()
    .runs.filter((run) => isLiveRunStatus(run.status) && claim(run.id))
    .map((run) => run.id)
  await Promise.all(runIds.map((runId) => reconcileRestartRunFor(context, runId)))
  return runIds.filter((runId) => {
    const run = context.findRun(runId)
    return isLiveRunStatus(run.status) && canReplayAfterRestart(context, run)
  })
}

async function reconcileRestartRunFor(context: RestartPort, runId: string): Promise<void> {
  const run = context.currentState().runs.find((candidate) => candidate.id === runId)
  if (!run || (isTerminal(run.status) && run.status !== 'unknown')) return
  if (!context.execution.status) {
    if (canReplayAfterRestart(context, run)) return markRestartReconnecting(context, runId)
    const unknown = context.commitAndWait({
      kind: 'run.finished',
      runId,
      status: 'unknown',
      finalText: '',
      usage: usageSnapshotForRun(run),
      error: 'The execution path cannot reconcile provider state after restart',
    })
    if (unknown !== undefined) await unknown
    return
  }
  await reconcileRestartSnapshot(context, runId)
}

async function reconcileRestartSnapshot(context: RestartPort, runId: string): Promise<void> {
  const status = context.execution.status
  if (!status) return
  let snapshot: Awaited<ReturnType<NonNullable<typeof context.execution.status>>>
  try {
    const run = context.findRun(runId)
    snapshot = await status({
      runId,
      ...(run.providerSessionId === undefined ? {} : { providerSessionId: run.providerSessionId }),
      ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
      ...retainedExecutionRecoveryContext(run, context.currentState().workspace),
    })
  } catch (error) {
    await markRestartReconnecting(context, runId)
    if (canReplayAfterRestart(context, context.findRun(runId))) return
    await commitRequired(context, {
      kind: 'run.unknown',
      runId,
      detail: `provider reconciliation failed after restart: ${runtimeFailure(error, 'RUNTIME_RECONCILIATION_ERROR').text}`,
    })
    return
  }
  const current = context.findRun(runId)
  if (
    !snapshot ||
    snapshot.runId !== runId ||
    (current.providerSessionId !== undefined && snapshot.sessionId !== current.providerSessionId)
  ) {
    await markRestartReconnecting(context, runId)
    if (canReplayAfterRestart(context, current)) return
    await commitRequired(context, {
      kind: 'run.unknown',
      runId,
      detail: 'Provider reconciliation returned no matching run identity',
    })
    return
  }
  await markRestartReconnecting(context, runId)
  await reconcileSnapshot(context, runId, snapshot)
}

async function reconcileSnapshot(
  context: RestartPort,
  runId: string,
  snapshot: NonNullable<Awaited<ReturnType<NonNullable<typeof context.execution.status>>>>,
): Promise<void> {
  const current = context.currentState().runs.find((candidate) => candidate.id === runId)
  if (!current) return
  if (snapshot.status === 'unknown' && canReplayAfterRestart(context, current)) return
  const evidence = canonicalDigest({
    runId,
    sessionId: snapshot.sessionId ?? null,
    cursor: snapshot.cursor ?? null,
    status: snapshot.status,
    detail: snapshot.detail ?? null,
  })
  await commitWhile(
    context,
    [
      {
        kind: 'run.reconciled',
        runId,
        status: snapshot.status,
        from: current.status,
        to: snapshot.status,
        evidence,
        ...(snapshot.detail === undefined ? {} : { detail: snapshot.detail }),
      },
      ...(isTerminal(snapshot.status)
        ? [
            {
              kind: 'run.finished' as const,
              runId,
              status: snapshot.status,
              finalText: snapshot.finalText ?? '',
              usage: snapshot.usage ?? usageSnapshotForRun(current),
              ...snapshotFailure(
                snapshot,
                'RUNTIME_RECONCILIATION_ERROR',
                'RUNTIME_RECONCILIATION_STATUS',
              ),
            },
          ]
        : []),
    ],
    whileRunStatus(runId, (status) => status === current.status),
  )
}

function canReplayAfterRestart(context: RestartPort, run: BraidState['runs'][number]): boolean {
  return Boolean(
    run.capabilities.streaming.replay &&
      run.capabilities.events.cursor &&
      context.execution.reconnect,
  )
}

async function markRestartReconnecting(context: RestartPort, runId: string): Promise<void> {
  const run = context.findRun(runId)
  if (run.status === 'reconnecting') return
  await commitRequired(context, {
    kind: 'run.reconnecting',
    runId,
    ...(run.lastCursor === undefined ? {} : { after: run.lastCursor }),
  })
}

async function commitRequired(context: JournalWriter, event: BraidEvent): Promise<void> {
  await context.commitAndWait(event)
}

export function admitPersistedSend(input: {
  readonly effects: SerializedEffectCoordinator
  readonly operations: Pick<RunLedger, 'getOperation'>
  readonly state: () => BraidState
  readonly operationId: string
  readonly digest: string
}): SendReceipt | undefined {
  const state = input.state()
  const persisted = input.effects.current(input.operationId)
  if (persisted && persisted.requestDigest !== input.digest) {
    input.effects.start(
      {
        operationId: input.operationId,
        effectKind: 'run.execute',
        request: { digest: input.digest },
      },
      { dispatch: async () => ({ status: 'failed', detail: 'OPERATION_CONFLICT' }) },
    )
    throw new AppError(
      'OPERATION_CONFLICT',
      `Operation ${input.operationId} was already used with different input`,
    )
  }
  if (persisted && (persisted.status === 'pending' || persisted.status === 'conflict')) {
    throw new AppError(
      'OPERATION_REQUIRES_RECONCILIATION',
      `Operation ${input.operationId} needs provider reconciliation before it can be retried`,
    )
  }
  const previous = input.operations.getOperation(input.operationId)
  if (previous) {
    if (previous.digest !== input.digest)
      throw new AppError(
        'OPERATION_CONFLICT',
        `Operation ${input.operationId} was already used with different input`,
      )
    return {
      operationId: input.operationId,
      runId: previous.runId,
      revision: state.revision,
      replayed: true,
      admission: previous.admission,
      completion: previous.completion.then(() => input.state()),
    }
  }
  const persistedRun = state.runs.find((run) => run.operationId === input.operationId)
  if (persisted && persistedRun) {
    return {
      operationId: input.operationId,
      runId: persistedRun.id,
      revision: state.revision,
      replayed: true,
      admission: persistedRun.receipt,
      completion: Promise.resolve(input.state()),
    }
  }
  if (persisted)
    throw new AppError(
      'OPERATION_REQUIRES_RECONCILIATION',
      `Operation ${input.operationId} needs provider reconciliation before it can be retried`,
    )
  return undefined
}

export interface CommitApplicationEventInput {
  readonly state: BraidState
  readonly event: BraidEvent
  readonly journal: ApplicationJournal
  readonly clock: Clock
  readonly providerEventKeys: Pick<RunLedger, 'hasProviderEvent' | 'addProviderEvent'>
  readonly publishState: (state: BraidState) => void
  readonly subscribers: ReadonlySet<AppSubscriber>
}

function redactedEventForCommit(event: BraidEvent): BraidEvent {
  const redacted = redactBraidEvent(event)
  if (
    redacted.kind === 'analysis.created' ||
    redacted.kind === 'analysis.updated' ||
    redacted.kind === 'analysis.completed'
  ) {
    assertAnalysisRecord(redacted.analysis)
  }
  return redacted
}

/**
 * Every subscriber gets the same state: the reducer froze it, so none can change it for another.
 * A copy would cost time in proportion to the whole conversation for every event.
 */
function publishToSubscribers(
  subscribers: ReadonlySet<AppSubscriber>,
  state: BraidState,
  envelope: BraidEventEnvelope,
): void {
  if (subscribers.size === 0) return
  const publishedState = isSettled(state) ? state : structuredClone(state)
  const publishedEnvelope = structuredClone(envelope)
  for (const subscriber of subscribers) {
    try {
      subscriber(publishedState, publishedEnvelope)
    } catch {
      // A renderer cannot change the durable transition.
    }
  }
}

export function commitApplicationEvent(input: CommitApplicationEventInput): BraidState {
  const key = providerEventKey(input.event)
  if (key && input.providerEventKeys.hasProviderEvent(key)) return input.state
  if (input.journal.declines?.(input.event) === true) return input.state
  const redacted = redactedEventForCommit(input.event)
  const envelope = input.journal.envelope
    ? input.journal.envelope(input.state, redacted)
    : {
        sequence: input.state.sequence + 1,
        revision: input.state.revision + 1,
        occurredAt: input.clock.now(),
        event: redacted,
      }
  const result = input.journal.append(envelope)
  if (result !== undefined && typeof (result as Promise<unknown>).then === 'function') {
    throw new AppError(
      'ASYNC_COMMIT_REQUIRED',
      'This journal requires an awaited durable transition',
    )
  }
  const appendResult = result as { readonly appended?: boolean } | undefined
  if (appendResult?.appended === false) return input.state
  const nextState = reduceEvent(input.state, envelope)
  if (key) input.providerEventKeys.addProviderEvent(key)
  input.publishState(nextState)
  publishToSubscribers(input.subscribers, nextState, envelope)
  return nextState
}

export async function commitApplicationEventAsync(
  input: CommitApplicationEventInput,
): Promise<BraidState> {
  return (await commitApplicationEventsAsync(input, [input.event])).state
}

/**
 * Commits events as one transition. `admit` sees the state they would apply to, after every earlier
 * and foreign transition; when it refuses, nothing is written and the result says so.
 */
export async function commitApplicationEventsAsync(
  input: Omit<CommitApplicationEventInput, 'event'>,
  events: readonly BraidEvent[],
  validate: (state: BraidState) => void = () => {},
  admit: (state: BraidState) => boolean = () => true,
): Promise<{ readonly state: BraidState; readonly committed: boolean }> {
  const commit = async (foreign: readonly BraidEventEnvelope[]) => {
    let state = input.state
    for (const envelope of foreign) {
      state = reduceEvent(state, envelope)
      const key = providerEventKey(envelope.event)
      if (key) input.providerEventKeys.addProviderEvent(key)
    }
    if (foreign.length > 0) input.publishState(state)
    validate(state)
    if (!admit(state)) return { state, committed: false }
    for (const event of events)
      state = await commitApplicationEventUnlocked({ ...input, state, event })
    return { state, committed: true }
  }
  return input.journal.withTransition === undefined
    ? commit([])
    : input.journal.withTransition(commit)
}

async function commitApplicationEventUnlocked(
  input: CommitApplicationEventInput,
): Promise<BraidState> {
  const key = providerEventKey(input.event)
  if (key && input.providerEventKeys.hasProviderEvent(key)) return input.state
  if (input.journal.declines?.(input.event) === true) return input.state
  const redacted = redactedEventForCommit(input.event)
  const envelope = input.journal.envelope
    ? input.journal.envelope(input.state, redacted)
    : {
        sequence: input.state.sequence + 1,
        revision: input.state.revision + 1,
        occurredAt: input.clock.now(),
        event: redacted,
      }
  const nextState = reduceEvent(input.state, envelope)
  const result = input.journal.appendWithState
    ? await input.journal.appendWithState(envelope, nextState)
    : await input.journal.append(envelope)
  if (result?.appended === false) return input.state
  if (key) input.providerEventKeys.addProviderEvent(key)
  input.publishState(nextState)
  publishToSubscribers(input.subscribers, nextState, envelope)
  return nextState
}

export function isEffectStorage(value: unknown): value is EffectStoragePort {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<EffectStoragePort>
  return (
    typeof candidate.reserveEffect === 'function' &&
    typeof candidate.current === 'function' &&
    typeof candidate.latest === 'function' &&
    typeof candidate.appendEffect === 'function' &&
    typeof candidate.history === 'function'
  )
}
