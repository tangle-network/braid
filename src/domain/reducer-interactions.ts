import { canonicalDigest } from './canonical.js'
import { reserveCause, reserveText } from './content-budget.js'
import type { BraidEvent } from './events.js'
import { createOperationId } from './ids.js'
import { DomainInvariantError } from './invariants-base.js'
import { assertAutomationRuleRecord } from './invariants-runtime.js'
import { nativeChildEvent, projectNativeChild } from './native-children.js'
import { safePublicIdentifier } from './provider-values.js'
import {
  activity,
  addActivity,
  assertTerminalTransition,
  findRun,
  MAX_RUN_EVENT_DETAILS,
  MAX_RUN_INTERACTIONS,
  type ReducerBase,
  sourceFromProvider,
  terminalMessageStatus,
  terminalPartStatus,
  updateMessage,
  updateRun,
  upsertPart,
  withPendingInteractionIndex,
  withProviderProgress,
} from './reducer-support.js'
import { finalizeRunUsage } from './run-usage.js'
import type { BraidInteraction, BraidRun, BraidState } from './state.js'

type InteractionEvent = Extract<
  BraidEvent,
  {
    kind:
      | 'run.interaction'
      | 'run.interaction.cancelled'
      | 'run.interaction.response.requested'
      | 'run.interaction.responded'
      | 'run.status.changed'
      | 'run.provider.event'
      | 'run.finished'
  }
>

export function reduceInteractionEvent(
  state: BraidState,
  event: InteractionEvent,
  base: ReducerBase,
  journaledAt: string,
): BraidState {
  switch (event.kind) {
    case 'run.interaction': {
      const run = findRun(state, event.runId)
      const source = sourceFromProvider(event.provider) ?? {}
      const existing = run.interactions.find((item) => item.request.id === event.request.id)
      if (existing !== undefined) {
        if (!sameInteractionEvent(existing, event.request, event.responseBinding, source)) {
          throw interactionInvariant(
            `Interaction ${event.request.id} was requested with different data`,
          )
        }
        return {
          ...state,
          ...base,
          runs: updateRun(state, event.runId, (candidate) =>
            withProviderProgress(candidate, event.provider),
          ),
        }
      }
      if (run.pendingInteractionIds?.includes(event.request.id)) {
        throw interactionInvariant(`Interaction ${event.request.id} is not available`)
      }
      const interaction: BraidInteraction = {
        request: event.request,
        responseBinding: event.responseBinding,
        runId: event.runId,
        source,
        receivedAt: event.provider?.receivedAt ?? journaledAt,
        status: 'pending',
      }
      const interactions = [...run.interactions, interaction]
      const visibleInteractions = interactions.slice(-MAX_RUN_INTERACTIONS)
      return {
        ...state,
        ...base,
        runs: updateRun(state, event.runId, (run) =>
          addActivity(
            {
              ...withPendingInteractionIndex(
                {
                  ...withProviderProgress(run, event.provider),
                  status: 'waiting',
                  ...(interactions.length > MAX_RUN_INTERACTIONS
                    ? { interactionsTruncated: true }
                    : {}),
                },
                interactions,
              ),
              interactions: visibleInteractions,
            },
            activity(event, 'interaction', event.request.kind, event.request.title, source),
          ),
        ),
      }
    }
    case 'run.interaction.cancelled': {
      const run = findRun(state, event.runId)
      const current = interactionFor(run, event.interactionId)
      // A provider close cancels only a pending request. Providers also close a request after
      // delivering any response, so once a response is in flight or recorded the close is
      // provider progress: it never overwrites accepted, declined, or cancelled, and an unknown
      // response stays unknown so a retry of the same operation can still settle it.
      if (current.status !== 'pending') return providerProgress(state, run, event.provider, base)
      const next = withoutResponseOperation(current, 'cancelled')
      return {
        ...state,
        ...base,
        runs: updateRun(state, event.runId, (candidate) =>
          resumeRunAfterInteraction(
            withPendingInteractionIndex(
              withProviderProgress(candidate, event.provider),
              replaceInteraction(candidate, event.interactionId, next),
            ),
          ),
        ),
      }
    }
    case 'run.interaction.response.requested': {
      const run = findRun(state, event.runId)
      const current = interactionFor(run, event.interactionId)
      if (event.automationRule !== undefined) assertAutomationRuleRecord(event.automationRule)
      if (current.status === 'responding') {
        if (sameResponseRequest(current, event)) return { ...state, ...base }
        throw interactionInvariant(
          `Interaction ${event.interactionId} has a different response operation`,
        )
      }
      if (current.status !== 'pending') {
        throw interactionInvariant(
          `Interaction ${event.interactionId} cannot transition from ${current.status} to responding`,
        )
      }
      const next: BraidInteraction = {
        ...current,
        status: 'responding',
        responseOperation: {
          operationId: createOperationId(event.operationId),
          outcome: event.outcome,
          requestedOutcome: event.outcome,
          ...(event.dataDigest === undefined ? {} : { dataDigest: event.dataDigest }),
          containsSecret: event.containsSecret,
          ...(event.automationRule === undefined ? {} : { automationRule: event.automationRule }),
        },
      }
      return {
        ...state,
        ...base,
        runs: updateRun(state, event.runId, (run) => ({
          ...run,
          ...withPendingInteractionIndex(run, replaceInteraction(run, event.interactionId, next)),
        })),
      }
    }
    case 'run.interaction.responded': {
      const run = findRun(state, event.runId)
      const current = interactionFor(run, event.interactionId)
      if (current.status !== 'responding') {
        if (isTerminalInteraction(current.status)) {
          if (sameResponseResult(current, event)) {
            return {
              ...state,
              ...base,
              ...(event.outcome === 'unknown'
                ? { lastError: event.detail ?? 'Interaction response is unknown' }
                : {}),
            }
          }
          if (!canResolveUnknownResponse(current, event))
            throw interactionInvariant(
              `Interaction ${event.interactionId} has a different response result`,
            )
        } else
          throw interactionInvariant(
            `Interaction ${event.interactionId} cannot be resolved from ${current.status}`,
          )
      }
      const responseOperation = current.responseOperation
      if (responseOperation === undefined)
        throw interactionInvariant(
          `Interaction ${event.interactionId} has no response operation to resolve`,
        )
      assertResponseMatches(responseOperation, event)
      const nextStatus = interactionStatusForOutcome(event.outcome)
      const next: BraidInteraction = {
        ...current,
        status: nextStatus,
        responseOperation: responseOperationForResult(responseOperation, event),
      }
      return {
        ...state,
        ...base,
        lastError:
          event.outcome === 'unknown'
            ? (event.detail ?? 'Interaction response is unknown')
            : state.lastError,
        runs: updateRun(state, event.runId, (run) =>
          resumeRunAfterInteraction(
            withPendingInteractionIndex(run, replaceInteraction(run, event.interactionId, next)),
          ),
        ),
      }
    }
    case 'run.status.changed': {
      const current = findRun(state, event.runId)
      // A status read beside a detached run records what its runner did. Only `run.detached`
      // detaches a run, so one that was attached, stopped or settled since keeps its status.
      const status = event.status === 'detached' ? current.status : event.status
      assertTerminalTransition(current.status, status)
      return {
        ...state,
        ...base,
        runs: updateRun(state, event.runId, (run) => {
          // A provider that reports its run failed names the cause in the status. The run's final
          // may never follow, because its stream can end at the failure, so the run keeps that
          // cause until a final names its own.
          const cause =
            status === 'failed' && event.detail !== undefined && run.terminalReason === undefined
              ? reserveCause(run, event.detail)
              : undefined
          const failed = cause === undefined ? run : { ...cause.run, terminalReason: cause.value }
          return addActivity(
            { ...withProviderProgress({ ...failed, status }, event.provider) },
            activity(event, 'status', event.status, event.detail),
          )
        }),
      }
    }
    case 'run.provider.event': {
      const child =
        event.envelope.event.type === 'child-task'
          ? nativeChildEvent(event.envelope.event)
          : undefined
      return {
        ...state,
        ...base,
        runs: updateRun(state, event.runId, (run) => ({
          ...withProviderProgress(run, event.provider),
          ...(child === undefined
            ? {}
            : { nativeChildren: projectNativeChild(run.nativeChildren, child) }),
          ...(event.envelope.event.type === 'session.updated'
            ? {
                harnessSessionId:
                  safePublicIdentifier(event.envelope.event.sessionId) ?? run.harnessSessionId,
              }
            : {}),
          eventDetails: [
            ...run.eventDetails,
            {
              eventId: event.envelope.eventId,
              sequence: event.envelope.sequence,
              type: event.envelope.event.type,
              ...(event.envelope.cursor === undefined ? {} : { cursor: event.envelope.cursor }),
              ...(event.envelope.occurredAt === undefined
                ? {}
                : { occurredAt: event.envelope.occurredAt }),
            },
          ].slice(-MAX_RUN_EVENT_DETAILS),
          ...(run.eventDetails.length + 1 > MAX_RUN_EVENT_DETAILS
            ? { eventDetailsTruncated: true }
            : {}),
        })),
      }
    }
    case 'run.finished':
      return reduceFinishedEvent(state, event, base)
    default: {
      const exhaustive: never = event
      return exhaustive
    }
  }
}

/**
 * An answer to the last pending interaction, or its provider closing it unanswered (its time ran
 * out, its runner withdrew it), releases the run back to streaming. The waiting status
 * is derived here instead of stored on the interaction, so journals written before this rule
 * replay to the same state. A run that already ended keeps its terminal status, because a late
 * or repeated answer must not wake it, and a legacy truncated run whose pending index is unknown
 * is left waiting rather than guessed at.
 */
function resumeRunAfterInteraction(run: BraidRun): BraidRun {
  const pending = run.pendingInteractionIds
  if (run.status !== 'waiting' || pending === undefined || pending.length > 0) return run
  return { ...run, status: 'streaming' }
}

function withoutResponseOperation(
  interaction: BraidInteraction,
  status: BraidInteraction['status'],
): BraidInteraction {
  const { responseOperation: _responseOperation, ...rest } = interaction
  return { ...rest, status }
}

function interactionFor(run: BraidState['runs'][number], interactionId: string): BraidInteraction {
  const interaction = run.interactions.find((item) => item.request.id === interactionId)
  if (interaction === undefined)
    throw interactionInvariant(`Interaction ${interactionId} is unknown`)
  return interaction
}

function replaceInteraction(
  run: BraidState['runs'][number],
  interactionId: string,
  replacement: BraidInteraction,
): readonly BraidInteraction[] {
  return run.interactions.map((item) => (item.request.id === interactionId ? replacement : item))
}

function sameInteractionEvent(
  current: BraidInteraction,
  request: BraidInteraction['request'],
  responseBinding: BraidInteraction['responseBinding'],
  source: BraidInteraction['source'],
): boolean {
  return (
    canonicalDigest(current.request) === canonicalDigest(request) &&
    canonicalDigest(current.responseBinding) === canonicalDigest(responseBinding) &&
    canonicalDigest(current.source) === canonicalDigest(source)
  )
}

function sameResponseRequest(
  current: BraidInteraction,
  event: Extract<BraidEvent, { kind: 'run.interaction.response.requested' }>,
): boolean {
  const response = current.responseOperation
  return (
    response !== undefined &&
    response.operationId === createOperationId(event.operationId) &&
    (response.requestedOutcome ?? response.outcome) === event.outcome &&
    (response.dataDigest ?? undefined) === (event.dataDigest ?? undefined) &&
    response.containsSecret === event.containsSecret &&
    canonicalDigest(response.automationRule ?? null) ===
      canonicalDigest(event.automationRule ?? null)
  )
}

function sameResponseResult(
  current: BraidInteraction,
  event: Extract<BraidEvent, { kind: 'run.interaction.responded' }>,
): boolean {
  const response = current.responseOperation
  return (
    response !== undefined &&
    response.operationId === createOperationId(event.operationId) &&
    response.outcome === event.outcome &&
    (response.dataDigest ?? undefined) === (event.dataDigest ?? undefined) &&
    response.containsSecret === event.containsSecret &&
    interactionStatusForOutcome(event.outcome) === current.status
  )
}

function canResolveUnknownResponse(
  current: BraidInteraction,
  event: Extract<BraidEvent, { kind: 'run.interaction.responded' }>,
): boolean {
  const response = current.responseOperation
  return (
    current.status === 'unknown' &&
    event.outcome !== 'unknown' &&
    response !== undefined &&
    response.outcome === 'unknown' &&
    response.requestedOutcome === event.outcome &&
    response.operationId === createOperationId(event.operationId) &&
    (response.dataDigest ?? undefined) === (event.dataDigest ?? undefined) &&
    response.containsSecret === event.containsSecret
  )
}

function assertResponseMatches(
  response: NonNullable<BraidInteraction['responseOperation']>,
  event: Extract<BraidEvent, { kind: 'run.interaction.responded' }>,
): void {
  if (
    response.operationId !== createOperationId(event.operationId) ||
    (event.outcome !== 'unknown' &&
      (response.requestedOutcome ?? response.outcome) !== event.outcome) ||
    (response.dataDigest ?? undefined) !== (event.dataDigest ?? undefined) ||
    response.containsSecret !== event.containsSecret
  ) {
    throw interactionInvariant(`Interaction ${event.interactionId} has a different response result`)
  }
}

function responseOperationForResult(
  response: NonNullable<BraidInteraction['responseOperation']>,
  event: Extract<BraidEvent, { kind: 'run.interaction.responded' }>,
): NonNullable<BraidInteraction['responseOperation']> {
  const { dataDigest: _dataDigest, ...withoutDataDigest } = response
  return {
    ...withoutDataDigest,
    outcome: event.outcome,
    ...(event.dataDigest === undefined ? {} : { dataDigest: event.dataDigest }),
    containsSecret: event.containsSecret,
  }
}

function interactionStatusForOutcome(
  outcome: Extract<BraidEvent, { kind: 'run.interaction.responded' }>['outcome'],
): BraidInteraction['status'] {
  switch (outcome) {
    case 'accepted':
      return 'resolved'
    case 'declined':
      return 'declined'
    case 'cancelled':
      return 'cancelled'
    case 'unknown':
      return 'unknown'
    default: {
      const exhaustive: never = outcome
      return exhaustive
    }
  }
}

function isTerminalInteraction(status: BraidInteraction['status']): boolean {
  return status !== 'pending' && status !== 'responding'
}

function providerProgress(
  state: BraidState,
  run: BraidState['runs'][number],
  provider: Extract<BraidEvent, { kind: 'run.interaction.cancelled' }>['provider'],
  base: ReducerBase,
): BraidState {
  return {
    ...state,
    ...base,
    runs: updateRun(state, run.id, (candidate) => withProviderProgress(candidate, provider)),
  }
}

function interactionInvariant(message: string): DomainInvariantError {
  return new DomainInvariantError(message)
}

/**
 * Whether a run's final text only repeats what its separate text parts already show, each at the
 * point where the runner said it: every part, or the last ones. Shown again it would repeat every
 * answer. Only whole parts count: a last answer "12" is not in "512".
 */
function repeatsParts(text: string, parts: readonly { readonly text?: string }[]): boolean {
  if (parts.length < 2) return false
  const compact = (value: string) => value.replace(/\s+/gu, '')
  const said = compact(text)
  let shown = ''
  for (const part of parts.toReversed()) {
    shown = `${compact(part.text ?? '')}${shown}`
    if (shown.length >= said.length) return shown === said
  }
  return false
}

/** A final text cut to the run's bound must not replace the longer text that it repeats. */
function uncutText(
  said: string,
  bounded: string,
  parts: readonly { readonly text?: string }[],
): string {
  const shown = parts.length === 1 ? parts[0]?.text : undefined
  return bounded.length < said.length && shown?.startsWith(bounded) ? shown : bounded
}

function reduceFinishedEvent(
  state: BraidState,
  event: Extract<BraidEvent, { kind: 'run.finished' }>,
  base: ReducerBase,
): BraidState {
  const run = findRun(state, event.runId)
  const finalReservation = reserveText(run, event.finalText)
  const errorReservation =
    event.error === undefined ? undefined : reserveCause(finalReservation.run, event.error)
  const reasonReservation =
    event.reason === undefined
      ? undefined
      : reserveCause(errorReservation?.run ?? finalReservation.run, event.reason)
  const reservedRun = reasonReservation?.run ?? errorReservation?.run ?? finalReservation.run
  assertTerminalTransition(run.status, event.status === 'unknown' ? 'unknown' : event.status)
  const hasMissingHistory = state.missingHistory.some((range) => range.runId === event.runId)
  const messageStatus = hasMissingHistory ? 'incomplete' : terminalMessageStatus(event.status)
  return {
    ...state,
    ...base,
    lastError: errorReservation?.value ?? (event.status === 'failed' ? state.lastError : null),
    messages: updateMessage(state, event.runId, (message) => {
      const source = sourceFromProvider(event.provider)
      const textParts = message.parts.filter((part) => part.kind === 'text')
      const finalText =
        event.finalTextMode === 'append'
          ? `${message.text}${finalReservation.value}`
          : uncutText(event.finalText, finalReservation.value, textParts)
      const withFinalPart =
        finalText && !repeatsParts(finalText, textParts)
          ? upsertPart(message, {
              // Beside several texts it is one more, said last; in place of the first it would
              // take away what the person has already read.
              id:
                textParts.length > 1
                  ? `${event.runId}:final-text`
                  : (textParts[0]?.id ?? `${event.runId}:text`),
              kind: 'text',
              text: finalText,
              ...(source === undefined ? {} : { source }),
            })
          : message
      return {
        ...withFinalPart,
        text: finalText || withFinalPart.text,
        status: messageStatus,
        complete: event.status !== 'unknown' && !hasMissingHistory,
        parts: withFinalPart.parts.map((part) =>
          part.status === 'running'
            ? {
                ...part,
                status: terminalPartStatus(event.status),
              }
            : part,
        ),
      }
    }),
    runs: updateRun(state, event.runId, (candidate) => {
      const withProgress = withProviderProgress(
        {
          ...candidate,
          ...(reservedRun.contentBytes === undefined
            ? {}
            : { contentBytes: reservedRun.contentBytes }),
          ...(reservedRun.contentTruncated === undefined
            ? {}
            : { contentTruncated: reservedRun.contentTruncated }),
        },
        event.provider,
      )
      return {
        ...finalizeRunUsage(withProgress, event.usage),
        status: event.status,
        ...(errorReservation === undefined ? {} : { error: errorReservation.value }),
        ...(reasonReservation === undefined ? {} : { terminalReason: reasonReservation.value }),
        ...(event.nativeContinuationRefusal === undefined
          ? {}
          : { nativeContinuationRefusal: event.nativeContinuationRefusal }),
        complete: event.status !== 'unknown' && !hasMissingHistory,
      }
    }),
  }
}
