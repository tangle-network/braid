import type { RunAdmissionReceipt } from '../../domain/receipts.js'
import { type RecoveredMessage, recoveredMessage } from '../../domain/recovered-message.js'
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
    throw new RunStartRefusedError(
      'This message never reached the runner. Braid keeps only a copy with its secrets masked or its end cut off, so it does not send it again. Send it again yourself.',
    )
  return message
}

/** For a message its runner may have got: nothing is known about its run, and nothing is sent. */
export function maskedCopyError(): Error {
  return new Error(
    'Braid cannot tell whether this message reached the runner. It keeps only a copy with its secrets masked or its end cut off, so it does not send it again',
  )
}
