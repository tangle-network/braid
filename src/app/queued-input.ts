import { canonicalDigest } from '../domain/canonical.js'
import {
  MASKED_COPY_NOT_SENT,
  MASKED_COPY_UNCONFIRMED,
  QUEUED_NOT_SENT,
  type RecoveredMessage,
  recoveredMessage,
  type SentMessage,
} from '../domain/recovered-message.js'
import { redactBraidEvent } from '../domain/redaction.js'
import { isLiveRunStatus, type QueuedInput } from '../domain/state.js'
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
 * message compares every character in memory. After a restart only the masked copy is left: the
 * rest of the text is compared, and nobody can say whether a masked part is the same.
 */
export function isSameQueuedInput(
  context: LedgerAccess,
  queued: QueuedInput,
  input: SentMessage,
): boolean {
  const typed = context.ledger.queuedInput(queued.operationId)
  if (typed !== undefined) return isSameMessage(typed, input)
  const { text, attachments = [] } = input
  return isSameMessage(
    queued,
    redactBraidEvent({ ...queued, kind: 'run.queue.added' as const, text, attachments }),
  )
}

function isSameMessage(left: SentMessage, right: SentMessage): boolean {
  return (
    left.text === right.text &&
    canonicalDigest(left.attachments ?? []) === canonicalDigest(right.attachments ?? [])
  )
}

/** The steer that hands a waiting message to a run whose model is idle. */
export function deliveryOperationId(input: Pick<QueuedInput, 'operationId'>): string {
  return `${input.operationId}:deliver`
}

/** The provider confirmed the delivery, and only the journal does not say so yet. */
export async function isDelivered(context: LedgerAccess, input: QueuedInput): Promise<boolean> {
  const delivery = await context.ledger.getControl(deliveryOperationId(input))?.acknowledgement
  return delivery?.outcome === 'accepted' || delivery?.outcome === 'already-applied'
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
 * Takes a message nobody may send any more out of the queue. The line on the run it waited behind
 * keeps the masked copy in view and says why, so the person can send it again.
 */
export async function refuseMaskedInput(
  context: QueuedInputPort,
  input: QueuedInput,
): Promise<void> {
  const { operationId, runId } = input
  const delivery = await context.ledger.getControl(deliveryOperationId(input))?.acknowledgement
  const reason =
    delivery === undefined || delivery.outcome === 'rejected'
      ? MASKED_COPY_NOT_SENT
      : `${MASKED_COPY_UNCONFIRMED}. Check what the runner did before you send it again yourself.`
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
    (state) => state.queuedInputs.some((entry) => entry.operationId === operationId),
  )
}

/**
 * Says right after a restart which waiting messages Braid cannot send, instead of when their turn
 * comes. A run another live Braid follows is left to it, because that process may hold the text,
 * and a run whose outcome is unknown until that is settled.
 */
export async function refuseMaskedInputs(
  context: QueuedInputPort,
  owns: (runId: string) => boolean,
): Promise<void> {
  for (const input of context.currentState().queuedInputs) {
    const { status } = context.findRun(input.runId)
    if (status === 'unknown' || (isLiveRunStatus(status) && !owns(input.runId))) continue
    if (queuedMessage(context, input).masked && !(await isDelivered(context, input)))
      await refuseMaskedInput(context, input)
  }
}
