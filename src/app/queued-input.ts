import type { OperationStatus } from '../domain/entities.js'
import {
  DELIVERY_UNCONFIRMED,
  MASKED_COPY_NOT_SENT,
  MASKED_COPY_UNCONFIRMED,
  QUEUED_NOT_SENT,
  type RecoveredMessage,
  recoveredMessage,
  type SentMessage,
  sentMessageDigest,
} from '../domain/recovered-message.js'
import { redactBraidEvent } from '../domain/redaction.js'
import { sentMessagePart } from '../domain/sent-message.js'
import { activeRunForBranch, isLiveRunStatus, type QueuedInput } from '../domain/state.js'
import { turnTranscriptText } from '../domain/turn-input.js'
import type { JournalWriter, LedgerAccess, StateReader } from './application-ports.js'
import { commitWhile } from './run-guarded-commit.js'

type QueuedInputPort = StateReader & JournalWriter & LedgerAccess

/** The waiting message as the person typed it, or the masked copy a restart leaves. */
export function queuedMessage(context: LedgerAccess, input: QueuedInput): RecoveredMessage {
  return recoveredMessage(input, context.ledger.queuedInput(input.operationId))
}

/**
 * Whether an operation asked again brings the message it brought before. The process that took the
 * message compares a digest of every character. After a restart only the masked copy is left: the
 * rest of the text is compared, and nobody can say whether a masked part is the same.
 */
export function isSameQueuedInput(
  context: LedgerAccess,
  queued: QueuedInput,
  input: SentMessage,
): boolean {
  const typed = context.ledger.queuedInputDigest(queued.operationId)
  if (typed !== undefined) return typed === sentMessageDigest(input)
  const { text, attachments = [] } = input
  const masked = redactBraidEvent({ ...queued, kind: 'run.queue.added', text, attachments })
  return sentMessageDigest(queued) === sentMessageDigest(masked)
}

/** The steer that hands a waiting message to a run whose model is idle. */
export function deliveryOperationId(input: Pick<QueuedInput, 'operationId'>): string {
  return `${input.operationId}:deliver`
}

/** What the journal says about that steer. State outlives the ledger, which a snapshot shortens. */
function deliveryStatus(context: StateReader, input: QueuedInput): OperationStatus | undefined {
  const id = deliveryOperationId(input)
  return context.currentState().operations.find((operation) => operation.id === id)?.status
}

/** The provider confirmed the delivery, and only the queue does not say so yet. */
export function isDelivered(context: StateReader, input: QueuedInput): boolean {
  const status = deliveryStatus(context, input)
  return status === 'acknowledged' || status === 'terminal'
}

/**
 * The message was handed to a running agent and nobody knows whether it arrived: the answer was
 * lost, or Braid stopped before it came. A refused delivery is known to have done nothing.
 */
export function isUnconfirmed(context: StateReader, input: QueuedInput): boolean {
  const status = deliveryStatus(context, input)
  return status !== undefined && status !== 'failed' && !isDelivered(context, input)
}

/** Takes a message the runner has out of the queue, and shows it in the run that took it. */
export async function settleDelivered(
  context: QueuedInputPort,
  input: QueuedInput,
  toolName?: string,
): Promise<void> {
  const { operationId, runId } = input
  const { text, attachments } = queuedMessage(context, input)
  await commitWhile(
    context,
    [
      {
        kind: 'run.part.updated',
        runId,
        part: sentMessagePart(
          `${operationId}:sent`,
          turnTranscriptText(text, attachments),
          toolName,
        ),
        provider: {
          eventId: `${operationId}:sent`,
          providerSequence: context.findRun(runId).lastProviderSequence,
        },
      },
      { kind: 'run.queue.removed', runId, operationId },
    ],
    (state) => state.queuedInputs.some((entry) => entry.operationId === operationId),
  )
}

/** Why a queued message was never sent, for an operation asked again; undefined when it was. */
export function notSentReason(context: StateReader, operationId: string): string | undefined {
  const id = notSentEventId(operationId)
  return context
    .currentState()
    .messages.flatMap((message) => message.parts)
    .find((part) => part.kind === 'warning' && part.id.endsWith(`:warning:${id}`))?.text
}

function notSentEventId(operationId: string): string {
  return `${operationId}:not-sent`
}

/**
 * Takes a message nobody may send any more out of the queue: only a masked copy of it is left, or
 * the runner may already have it. The line on the run it waited behind shows the text as the
 * journal keeps it and says why, so the person can decide whether to send it again.
 */
export async function refuseQueuedInput(
  context: QueuedInputPort,
  input: QueuedInput,
): Promise<void> {
  const { operationId, runId } = input
  const doubt = queuedMessage(context, input).masked
    ? MASKED_COPY_UNCONFIRMED
    : DELIVERY_UNCONFIRMED
  const reason = isUnconfirmed(context, input)
    ? `${doubt}. Check what the runner did before you send it again yourself.`
    : MASKED_COPY_NOT_SENT
  // Its own run was recorded before the process died, and that run says what became of it.
  const sent = context.currentState().runs.some((run) => run.operationId === operationId)
  await commitWhile(
    context,
    [
      ...(sent
        ? []
        : [
            {
              kind: 'run.warning' as const,
              runId,
              code: QUEUED_NOT_SENT,
              message: `${reason}\n\n${turnTranscriptText(input.text, input.attachments)}`,
              provider: {
                eventId: notSentEventId(operationId),
                providerSequence: context.findRun(runId).lastProviderSequence,
              },
            },
          ]),
      { kind: 'run.queue.removed', runId, operationId },
    ],
    // Another live Braid may have sent it since: then that process takes it out.
    (state) =>
      state.queuedInputs.some((entry) => entry.operationId === operationId) &&
      (sent || !state.runs.some((run) => run.operationId === operationId)),
  )
}

/**
 * Says right after a restart which waiting messages Braid cannot send, instead of when their turn
 * comes. A message behind a run another live Braid follows is left to it, because that process may
 * hold the text, and one behind a run whose outcome is unknown until that is settled.
 */
export async function refuseMaskedInputs(
  context: QueuedInputPort,
  owns: (runId: string) => boolean,
): Promise<void> {
  for (const input of context.currentState().queuedInputs) {
    const queuedOn = context.findRun(input.runId)
    // Each of several messages behind one run becomes a run of its own, and the rest wait for that.
    const { id, status } =
      activeRunForBranch(
        context.currentState(),
        input.conversationId ?? queuedOn.conversationId,
        input.branchId ?? queuedOn.branchId,
      ) ?? queuedOn
    if (status === 'unknown' || (isLiveRunStatus(status) && !owns(id))) continue
    if (queuedMessage(context, input).masked && !isDelivered(context, input))
      await refuseQueuedInput(context, input)
  }
}
