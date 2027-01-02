import { canonicalDigest } from '../domain/canonical.js'
import type { BraidEvent } from '../domain/events.js'
import { redactSensitiveText } from '../domain/redaction.js'
import { usageSnapshotForRun } from '../domain/run-usage.js'
import type { BraidRun } from '../domain/state.js'
import type { TurnAttachment } from '../domain/turn-input.js'
import type { ControlAcknowledgement } from '../ports/execution.js'
import type {
  ControlEffectRequest,
  ControlPort,
  JournalWriter,
  QueuePort,
  RuntimeStreamSanitizerAccess,
  StateReader,
} from './application-ports.js'
import type { ControlOperationRecord, ControlReceipt, QueueReceipt } from './application-types.js'
import { AppError } from './errors.js'
import { cancelReasonFingerprint } from './operation-ledger.js'
import { isSameQueuedInput } from './queued-input.js'
import { commitWhile, whileRunStatus } from './run-guarded-commit.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'
import { isStoppableRun, isTerminal } from './run-status.js'
import { resolveRunTarget } from './run-targets.js'

/**
 * A queue operation asked again does not match its record. That record can be of the same message:
 * an earlier Braid masked and cut texts in its own way, so the copies differ after an upgrade.
 */
export function queueConflict(operationId: string): AppError {
  return new AppError(
    'OPERATION_CONFLICT',
    `Operation ${operationId} has different input or was recorded by an earlier Braid; check the run before you send it again under a new ID`,
  )
}

export function queueRunInput(
  context: QueuePort,
  input: {
    readonly operationId: string
    readonly text: string
    readonly attachments?: readonly TurnAttachment[]
    readonly runId?: string
  },
): QueueReceipt {
  if (!input.operationId) throw new AppError('OPERATION_ID_REQUIRED', 'queue requires operationId')
  if (!input.text.trim() && (input.attachments?.length ?? 0) === 0)
    throw new AppError('EMPTY_MESSAGE', 'Queued input must not be empty')
  const existing = context
    .currentState()
    .queuedInputs.find((queued) => queued.operationId === input.operationId)
  const run = resolveRunTarget(context.currentState(), input, existing?.runId)
  const runId = run.id
  if (existing) {
    if (existing.runId !== runId || !isSameQueuedInput(context, existing, input))
      throw queueConflict(input.operationId)
    return {
      operationId: input.operationId,
      runId,
      position: existing.position,
      revision: context.currentState().revision,
    }
  }
  if (isTerminal(run.status)) throw new AppError('UNKNOWN_RUN', `Run ${run.id} is not active`)
  if (!run.capabilities.controls.queue)
    throw new AppError('CAPABILITY_UNAVAILABLE', 'Queued input is not supported by this run')
  if (context.currentState().queuedInputs.length >= 4096)
    throw new AppError('QUEUE_FULL', 'The durable input queue is full')
  const position = context.currentState().queuedInputs.length + 1
  context.ledger.keepQueuedInput(input.operationId, {
    text: input.text,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
  })
  const durable = context.commitAndWait({
    kind: 'run.queue.added',
    runId,
    operationId: input.operationId,
    text: input.text,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    position,
    conversationId: run.conversationId,
    branchId: run.branchId,
  })
  return {
    operationId: input.operationId,
    runId,
    position,
    revision: context.currentState().revision,
    ...(durable === undefined ? {} : { completion: Promise.resolve(durable) }),
  }
}
export async function steerRun(
  context: ControlPort,
  input: { readonly operationId: string; readonly runId?: string; readonly text: string },
): Promise<ControlReceipt> {
  const previous = context.ledger.getControl(input.operationId)
  const run = resolveRunTarget(context.currentState(), input, previous?.runId)
  if (previous === undefined && isTerminal(run.status))
    throw new AppError('UNKNOWN_RUN', `Run ${run.id} is not active`)
  if (!run.capabilities.controls.steer || !context.execution.steerRun)
    throw new AppError('CAPABILITY_UNAVAILABLE', 'Live steering is not supported by this run')
  const providerSessionId =
    previous === undefined ? run.providerSessionId : previous.providerSessionId
  const request: ControlEffectRequest = {
    operationId: input.operationId,
    runId: run.id,
    control: 'steer',
    text: input.text,
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
    recovery: retainedExecutionRecoveryContext(run, context.currentState().workspace),
  }
  return control(context, request, 'steer')
}
export async function cancelRun(
  context: ControlPort,
  input: {
    readonly operationId: string
    readonly runId?: string
    readonly reason?: string
    readonly terminalStatus?: 'cancelled' | 'aborted'
    readonly legacy?: boolean
  },
  maskProviderReason = false,
): Promise<ControlReceipt> {
  const previous = context.ledger.getControl(input.operationId)
  const run = resolveRunTarget(context.currentState(), input, previous?.runId)
  if (context.ledger.getControl(input.operationId) === undefined && !isStoppableRun(run))
    throw new AppError('UNKNOWN_RUN', `Run ${run.id} is not active`)
  if (!run.capabilities.controls.cancel && !input.legacy)
    throw new AppError('CAPABILITY_UNAVAILABLE', 'This run does not advertise cancellation support')
  const providerSessionId =
    previous === undefined ? run.providerSessionId : previous.providerSessionId
  const reasonFingerprint =
    input.reason === undefined
      ? undefined
      : cancelReasonFingerprint(context, input.operationId, input.reason)
  const request: ControlEffectRequest = {
    operationId: input.operationId,
    runId: run.id,
    control: 'cancel',
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
    recovery: retainedExecutionRecoveryContext(run, context.currentState().workspace),
    ...(input.reason === undefined
      ? {}
      : { reason: maskProviderReason ? redactSensitiveText(input.reason) : input.reason }),
  }
  return control(context, request, 'cancel', input.terminalStatus ?? 'cancelled', reasonFingerprint)
}
export async function detachRun(
  context: ControlPort,
  input: { readonly operationId: string; readonly runId?: string },
): Promise<ControlReceipt> {
  const previous = context.ledger.getControl(input.operationId)
  const run = resolveRunTarget(context.currentState(), input, previous?.runId)
  if (
    !run.capabilities.streaming.detach ||
    !run.capabilities.controls.recreate ||
    !context.execution.detachRun
  )
    throw new AppError('CAPABILITY_UNAVAILABLE', 'This run cannot be detached')
  const cursor = previous === undefined ? run.lastCursor : previous.cursor
  const providerSessionId =
    previous === undefined ? run.providerSessionId : previous.providerSessionId
  const request: ControlEffectRequest = {
    operationId: input.operationId,
    runId: run.id,
    control: 'detach',
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
    ...(cursor === undefined ? {} : { cursor }),
    recovery: retainedExecutionRecoveryContext(run, context.currentState().workspace),
  }
  return control(context, request, 'detach')
}

async function control(
  context: ControlPort,
  request: ControlEffectRequest,
  controlKind: 'cancel' | 'steer' | 'detach',
  cancelStatus?: 'cancelled' | 'aborted',
  reasonFingerprint?: string,
): Promise<ControlReceipt> {
  const run = context.findRun(request.runId)
  // The digest is journaled, so it covers the masked text: a digest of a short secret gives the
  // secret away to whoever tries all of them. The exact text is compared in memory below.
  const digestWith = (reason: string | null) =>
    canonicalDigest({
      control: controlKind,
      runId: request.runId,
      providerSessionId: request.providerSessionId ?? null,
      reason,
      text: request.text === undefined ? null : redactSensitiveText(request.text),
      cursor: request.cursor ?? null,
    })
  const maskedReason = request.reason === undefined ? null : redactSensitiveText(request.reason)
  const digest = digestWith(maskedReason)
  const previous = context.ledger.getControl(request.operationId)
  if (previous) {
    if (
      // An older journal's digest covers the reason as it was given.
      (previous.digest !== digest && previous.digest !== digestWith(request.reason ?? null)) ||
      (previous.reasonFingerprint !== undefined &&
        previous.reasonFingerprint !== reasonFingerprint) ||
      (previous.text !== undefined && previous.text !== request.text)
    )
      throw new AppError(
        'OPERATION_CONFLICT',
        `Operation ${request.operationId} has different input`,
      )
    const acknowledgement = await previous.acknowledgement
    if (acknowledgement.outcome === 'unknown' && previous.replayNotice === undefined) {
      if (!context.currentEffect(request.operationId))
        return existingControlReceipt(context, request.operationId, controlKind, previous)
      const reconciled = await context.executeControl(request)
      await persistControlAcknowledgement(context, request, controlKind, reconciled)
      const next = {
        ...previous,
        acknowledgement: Promise.resolve(reconciled),
        completion: Promise.resolve(context.currentState()),
      }
      context.ledger.setControl(request.operationId, next)
      return existingControlReceipt(context, request.operationId, controlKind, next)
    }
    return existingControlReceipt(context, request.operationId, controlKind, previous)
  }

  if (controlKind === 'cancel') {
    const existing = context.ledger.controlForRun(request.runId, 'cancel')
    if (existing !== undefined && (await existing.acknowledgement).outcome !== 'unknown')
      return existingControlReceipt(context, request.operationId, controlKind, existing)
  }

  const { promise: acknowledgement, resolve: resolveAcknowledgement } =
    Promise.withResolvers<ControlAcknowledgement>()
  const {
    promise: completion,
    resolve: resolveCompletion,
    reject: rejectCompletion,
  } = Promise.withResolvers<import('../domain/state.js').BraidState>()
  const { promise: lateSettlementReady, resolve: resolveLateSettlementReady } =
    Promise.withResolvers<void>()
  context.ledger.setControl(request.operationId, {
    digest,
    ...(reasonFingerprint === undefined ? {} : { reasonFingerprint }),
    runId: request.runId,
    control: controlKind,
    acknowledgement,
    completion,
    lateSettlementReady,
    ...(request.providerSessionId === undefined
      ? {}
      : { providerSessionId: request.providerSessionId }),
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    ...(request.text === undefined ? {} : { text: request.text }),
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
  })

  let preflightAcknowledgement: ControlAcknowledgement | undefined
  try {
    const requested: BraidEvent = {
      kind: 'run.control.requested',
      runId: request.runId,
      operationId: request.operationId,
      control: controlKind,
      digest,
      // A process-local key distinguishes live retries only. Its binding cannot be reopened.
      ...(context.canRestoreReasonFingerprint && reasonFingerprint !== undefined
        ? { reasonFingerprint }
        : {}),
      ...(!context.canRestoreReasonFingerprint && reasonFingerprint !== undefined
        ? { reasonComparisonUnavailable: true }
        : {}),
      binding: {
        ...(request.providerSessionId === undefined
          ? {}
          : { providerSessionId: request.providerSessionId }),
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      },
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.text === undefined ? {} : { text: request.text }),
    }
    if (controlKind === 'cancel') {
      const legacyRequested: BraidEvent = {
        kind: 'run.cancel.requested',
        runId: request.runId,
        operationId: request.operationId,
        ...(request.reason === undefined ? {} : { reason: request.reason }),
      }
      await commitControlRequestBatch(context, [requested, legacyRequested])
      const afterRequest = context.findRun(request.runId)
      if (!isStoppableRun(afterRequest)) {
        preflightAcknowledgement = {
          operationId: request.operationId,
          outcome: 'rejected',
          detail: `Cancellation rejected because run ${request.runId} reached terminal status ${afterRequest.status} before the request was applied`,
        }
        await persistControlAcknowledgement(context, request, controlKind, preflightAcknowledgement)
      } else {
        context.ledger.markExplicitlyCancelled(request.runId)
        context.ledger.markCancellationPending(request.runId)
        context.ledger.setCancelStatus(request.runId, cancelStatus ?? 'cancelled')
      }
    } else {
      await context.commitAndWait(requested)
      if (controlKind === 'detach') context.ledger.markDetached(request.runId)
    }
  } catch (error) {
    context.ledger.deleteControl(request.operationId)
    rejectCompletion(error)
    resolveLateSettlementReady()
    throw error
  }

  if (preflightAcknowledgement !== undefined) {
    resolveAcknowledgement(preflightAcknowledgement)
    resolveCompletion(structuredClone(context.currentState()))
    resolveLateSettlementReady()
    const ack = await acknowledgement
    return {
      operationId: request.operationId,
      runId: request.runId,
      control: controlKind,
      replayed: false,
      acknowledgement: ack,
      status: context.findRun(request.runId).status,
      completion,
    }
  }

  if (controlKind === 'cancel' && !context.execution.cancelRun)
    context.ledger.getAbort(request.runId)?.abort(new Error(request.reason ?? 'Cancelled'))
  void (async () => {
    let ack: ControlAcknowledgement
    try {
      ack = await context.executeControl(request, {
        onLateSettlement: (late) =>
          settleLateControl(context, request, late, cancelStatus ?? 'cancelled'),
      })
    } catch {
      ack = { operationId: request.operationId, outcome: 'unknown', detail: 'CONTROL_UNKNOWN' }
    }
    resolveAcknowledgement(ack)
    await persistControlAcknowledgement(context, request, controlKind, ack)
    if (ack.outcome === 'accepted' || ack.outcome === 'already-applied') {
      if (controlKind === 'cancel') {
        await applyAcceptedCancellation(context, request, run, cancelStatus ?? 'cancelled', ack)
      } else if (controlKind === 'detach') {
        context.ledger.getAbort(request.runId)?.abort(new Error('Detached by user'))
        // An event journaled while the request was in flight moved the run past the request's
        // cursor. The run is left at the last journaled cursor: an earlier one would make the
        // next follow read from the wrong place, or not read at all.
        const cursor = context.findRun(request.runId).lastCursor ?? request.cursor
        const detached = context.commitAndWait({
          kind: 'run.detached',
          runId: request.runId,
          ...(cursor === undefined ? {} : { cursor }),
          ...(ack.detail === undefined ? {} : { detail: ack.detail }),
        })
        if (detached !== undefined) await detached
      }
      resolveCompletion(structuredClone(context.currentState()))
      return
    }
    context.ledger.clearExplicitlyCancelled(request.runId)
    if (controlKind !== 'cancel' || ack.outcome === 'rejected') {
      context.ledger.clearCancellationPending(request.runId)
      context.ledger.clearCancelStatus(request.runId)
    }
    context.ledger.clearDetached(request.runId)
    if (
      controlKind !== 'steer' &&
      ack.outcome === 'unknown' &&
      !context.isTerminal(context.findRun(request.runId).status)
    ) {
      const unknown = context.commitAndWait(
        unknownEventWithPendingText(
          context,
          request.runId,
          ack.detail ?? 'Control outcome is unknown',
        ),
      )
      if (unknown !== undefined) await unknown
      context.streamSanitizer.reset(request.runId)
    }
    resolveCompletion(structuredClone(context.currentState()))
  })()
    .catch((error: unknown) => rejectCompletion(error))
    .finally(() => resolveLateSettlementReady())
  const ack = await acknowledgement
  return {
    operationId: request.operationId,
    runId: request.runId,
    control: controlKind,
    replayed: false,
    acknowledgement: ack,
    status: context.findRun(request.runId).status,
    completion,
  }
}

async function settleLateControl(
  context: ControlPort,
  request: ControlEffectRequest,
  acknowledgement: ControlAcknowledgement,
  cancelStatus: 'cancelled' | 'aborted',
): Promise<void> {
  const existing = context.ledger.getControl(request.operationId)
  if (existing === undefined) return
  if (existing.lateSettlement !== undefined) {
    await existing.lateSettlement
    return
  }
  const task = (async () => {
    await existing.lateSettlementReady
    const current = context.ledger.getControl(request.operationId)
    if (current === undefined) return
    const previous = await current.acknowledgement
    if (previous.outcome !== 'unknown') return

    await persistControlAcknowledgement(context, request, request.control, acknowledgement)
    const next = {
      ...current,
      acknowledgement: Promise.resolve(acknowledgement),
      completion: Promise.resolve(structuredClone(context.currentState())),
    }
    context.ledger.setControl(request.operationId, next)

    if (request.control === 'cancel') {
      if (acknowledgement.outcome === 'accepted' || acknowledgement.outcome === 'already-applied') {
        await applyAcceptedCancellation(
          context,
          request,
          context.findRun(request.runId),
          cancelStatus,
          acknowledgement,
        )
      } else {
        context.ledger.clearCancellationPending(request.runId)
        context.ledger.clearCancelStatus(request.runId)
        if (!context.isTerminal(context.findRun(request.runId).status)) {
          const unknown = context.commitAndWait(
            unknownEventWithPendingText(
              context,
              request.runId,
              unknownCancellationDetail(acknowledgement.detail),
            ),
          )
          if (unknown !== undefined) await unknown
          context.streamSanitizer.reset(request.runId)
        }
      }
    }
    const settled = context.ledger.getControl(request.operationId)
    if (settled !== undefined) {
      context.ledger.setControl(request.operationId, {
        ...settled,
        acknowledgement: Promise.resolve(acknowledgement),
        completion: Promise.resolve(structuredClone(context.currentState())),
      })
    }
  })()
  context.ledger.setControl(request.operationId, { ...existing, lateSettlement: task })
  await task
}

async function applyAcceptedCancellation(
  context: ControlPort,
  request: ControlEffectRequest,
  originalRun: import('../domain/state.js').BraidRun,
  status: 'cancelled' | 'aborted',
  acknowledgement: ControlAcknowledgement,
): Promise<void> {
  context.ledger.getAbort(request.runId)?.abort(new Error(request.reason ?? 'Cancelled'))
  const run = context.findRun(request.runId)
  const terminalReason = confirmedCancellationDetail(acknowledgement.detail)
  if (
    context.ledger.isCancellationPending(request.runId) &&
    (run.status === 'unknown' || run.status === 'failed')
  ) {
    await commitWhile(
      context,
      [
        {
          kind: 'run.reconciled',
          runId: request.runId,
          operationId: request.operationId,
          status,
          from: run.status,
          to: status,
          correction: 'cancellation-confirmed',
          evidence: canonicalDigest({
            kind: 'provider-cancellation-confirmed',
            operationId: request.operationId,
            runId: request.runId,
            outcome: acknowledgement.outcome,
            detail: acknowledgement.detail ?? null,
          }),
          detail: terminalReason,
        },
      ],
      whileRunStatus(request.runId, (current) => current === run.status),
    )
  } else if (!context.isTerminal(run.status)) {
    await finishStoppedRun(
      context,
      originalRun,
      { status, reason: terminalReason },
      acknowledgement.usage,
    )
  }
  context.ledger.clearExplicitlyCancelled(request.runId)
  context.ledger.clearCancellationPending(request.runId)
  context.ledger.clearCancelStatus(request.runId)
}

/** Ends a run whose provider confirmed the stop, keeping the text its stream still held back. */
export async function finishStoppedRun(
  context: StateReader & JournalWriter & RuntimeStreamSanitizerAccess,
  run: BraidRun,
  end: {
    readonly status: 'cancelled' | 'aborted' | 'failed'
    readonly reason: string
    readonly error?: string
  },
  reportedUsage: ControlAcknowledgement['usage'],
): Promise<void> {
  const pendingText = context.streamSanitizer.finish(run.id, 'text')
  await commitWhile(
    context,
    [
      {
        kind: 'run.finished',
        runId: run.id,
        ...end,
        finalText: pendingText,
        ...(pendingText.length === 0 ? {} : { finalTextMode: 'append' as const }),
        usage: stoppedRunUsage(run, reportedUsage),
      },
    ],
    whileRunStatus(run.id, (current) => !context.isTerminal(current)),
  )
  context.streamSanitizer.reset(run.id)
}

/**
 * What a stopped run used. A provider that reports the whole run's usage beside the stop is
 * believed over the journal's count, which holds only what a follow of this run had read; a cost
 * the journal counted stays when the provider reports none.
 */
function stoppedRunUsage(
  run: Parameters<typeof usageSnapshotForRun>[0],
  reported: ControlAcknowledgement['usage'],
): ReturnType<typeof usageSnapshotForRun> {
  const counted = usageSnapshotForRun(run)
  if (reported === undefined) return counted
  const { tokensKnown: _tokensKnown, ...journaled } = counted
  if (reported.costUsd === undefined) {
    const { usdKnown: _usdKnown, ...tokens } = reported
    return { ...journaled, ...tokens }
  }
  const { usdKnown: _usdKnown, ...kept } = journaled
  return { ...kept, ...reported }
}

function unknownEventWithPendingText(
  context: ControlPort,
  runId: string,
  detail: string,
): BraidEvent {
  const pendingText = context.streamSanitizer.finish(runId, 'text')
  return {
    kind: 'run.unknown',
    runId,
    detail,
    ...(pendingText.length === 0 ? {} : { pendingText }),
  }
}

function confirmedCancellationDetail(detail: string | undefined): string {
  return detail === undefined ||
    detail === 'CONTROL_ACKNOWLEDGED' ||
    detail === 'Provider cancellation acknowledged'
    ? 'Cancellation acknowledged by the provider'
    : detail
}

function unknownCancellationDetail(detail: string | undefined): string {
  return detail === undefined || detail.startsWith('CONTROL_')
    ? 'Cancellation outcome could not be confirmed by the provider'
    : detail
}

async function commitControlRequestBatch(
  context: ControlPort,
  events: readonly BraidEvent[],
): Promise<void> {
  if (context.commitBatchAndWait !== undefined) {
    await context.commitBatchAndWait(events)
    return
  }
  for (const event of events) {
    await context.commitAndWait(event)
  }
}

async function persistControlAcknowledgement(
  context: ControlPort,
  request: ControlEffectRequest,
  control: 'cancel' | 'steer' | 'detach',
  acknowledgement: ControlAcknowledgement,
): Promise<void> {
  await context.commitAndWait({
    kind: 'run.control.acknowledged',
    runId: request.runId,
    operationId: request.operationId,
    control,
    outcome: acknowledgement.outcome,
    ...(acknowledgement.detail === undefined ? {} : { detail: acknowledgement.detail }),
  })
}

async function existingControlReceipt(
  context: ControlPort,
  operationId: string,
  control: 'cancel' | 'steer' | 'detach',
  record: ControlOperationRecord,
): Promise<ControlReceipt> {
  const acknowledgement = await record.acknowledgement
  return {
    operationId,
    runId: record.runId,
    control,
    replayed: true,
    ...(record.replayNotice === undefined ? {} : { notice: record.replayNotice }),
    acknowledgement,
    status: context.findRun(record.runId).status,
    completion: record.completion,
  }
}
