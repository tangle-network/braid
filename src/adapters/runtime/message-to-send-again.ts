import type { RunAdmissionReceipt } from '../../domain/receipts.js'
import {
  MASKED_COPY_NOT_SENT,
  MASKED_COPY_UNCONFIRMED,
  type RecoveredMessage,
  recoveredMessage,
} from '../../domain/recovered-message.js'
import {
  type RetainedExecutionRecoveryContext,
  RunStartRefusedError,
} from '../../ports/execution.js'

/**
 * The message of a run its runner never got, for one more send. Only what this process sent is
 * exact. After a restart the masked copy is left, and a copy that lost anything is not sent.
 */
export function messageToSendAgain(
  receipt: RunAdmissionReceipt,
  sent: RetainedExecutionRecoveryContext['sent'],
  exactProfile: boolean,
): RecoveredMessage {
  const message = recoveredMessage(receipt.requested, sent)
  if (message.masked || !exactProfile)
    throw new RunStartRefusedError(MASKED_COPY_NOT_SENT)
  return message
}

/** For a message its runner may have got: nothing is known about its run, and nothing is sent. */
export function maskedCopyError(): Error {
  return new Error(MASKED_COPY_UNCONFIRMED)
}
