import { canonicalDigest } from './canonical.js'
import { holdsRedactedText } from './redaction.js'
import type { TurnAttachment } from './turn-input.js'

/** A message as a person typed it. */
export interface SentMessage {
  readonly text: string
  readonly attachments?: readonly TurnAttachment[]
}

export function sentMessageDigest({ text, attachments = [] }: SentMessage): string {
  return canonicalDigest({ text, attachments })
}

/** What a person reads about a message that no longer exists as they typed it. */
export const MASKED_COPY_NOT_SENT =
  'This message never reached the runner. Braid keeps only a copy with its secrets masked or its end cut off, so it does not send it again. Send it again yourself.'
export const MASKED_COPY_UNCONFIRMED =
  'Braid cannot tell whether this message reached the runner. It keeps only a copy with its secrets masked or its end cut off, so it does not send it again'
/** The same doubt about a message Braid still holds whole: a second copy could run twice. */
export const DELIVERY_UNCONFIRMED =
  'Braid cannot tell whether this message reached the runner, so it does not send it again'

/** The warning code on a run whose waiting message nobody may send any more. */
export const QUEUED_NOT_SENT = 'QUEUED_NOT_SENT'

export interface RecoveredMessage {
  readonly text: string
  readonly attachments: readonly TurnAttachment[] | undefined
  /** The journal masked or cut off a part of the only copy that is left: nobody may send it. */
  readonly masked: boolean
}

/** A message for one more send: what this process sent, or else the copy its receipt keeps. */
export function recoveredMessage(
  requested: SentMessage,
  sent: SentMessage | undefined,
): RecoveredMessage {
  const { text, attachments } = sent ?? requested
  const kept = [text, ...(attachments ?? []).flatMap((part) => Object.values(part).map(String))]
  return { text, attachments, masked: sent === undefined && kept.some(holdsRedactedText) }
}
