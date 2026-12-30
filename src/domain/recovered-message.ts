import { holdsRedactedText } from './redaction.js'
import type { TurnAttachment } from './turn-input.js'

interface SentMessage {
  readonly text: string
  readonly attachments?: readonly TurnAttachment[]
}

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
