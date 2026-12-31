import { isLiveRunStatus, type QueuedInput } from '../domain/state.js'
import { turnTranscriptText } from '../domain/turn-input.js'
import type { ControlPort, ExecutionRunPort } from './application-ports.js'
import { askDelivery } from './queued-delivery-outcome.js'
import {
  deliveryOperationId,
  isDelivered,
  isUnconfirmed,
  queuedMessage,
  refuseQueuedInput,
  settleDelivered,
} from './queued-input.js'
import { steerRun } from './run-controls.js'
import { drainQueue } from './run-execution.js'

/**
 * Hands the oldest waiting message to a run whose model is idle and which only background work
 * still holds open.
 *
 * The runner's process and session are the ones the run already has, so the message is answered
 * with their memory while the work goes on, however long that takes. A message sent while the
 * model works waits for the end of its turn, as before. One message goes at a time: the answer to
 * it ends the wait, so the next message goes when the model is idle again, in the order sent.
 *
 * The runner gets what the person typed. When only a masked copy of that is left, the message is
 * not sent and the run says so, unless another live Braid follows the run: it may hold the text.
 *
 * A message the provider refuses or does not confirm stays queued. An unconfirmed one is asked for
 * again under the same identifier, which cannot run it twice.
 */
export async function deliverToHeldRun(
  context: ExecutionRunPort,
  control: ControlPort,
  runId: string,
  followed: boolean,
): Promise<void> {
  const next = deliverable(context, runId)
  if (next === undefined || !context.ledger.claimQueueDrain(next.input.operationId)) return
  const { input } = next
  try {
    if (isDelivered(context, input)) await settleDelivered(context, input, next.toolName)
    else if (queuedMessage(context, input).masked) {
      if (followed) await refuseQueuedInput(context, input)
    } else if (!isUnconfirmed(context, input)) await handOver(context, control, next)
    else if ((await askDelivery(context, input)) === 'delivered')
      await settleDelivered(context, input, next.toolName)
  } finally {
    context.ledger.releaseQueueDrain(input.operationId)
  }
  // The run may have ended while the provider was asked. Its end found this message taken and
  // left the queue alone, so the queue goes on from here.
  if (context.isTerminal(context.findRun(runId).status)) await drainQueue(context)
}

async function handOver(
  context: ExecutionRunPort,
  control: ControlPort,
  { input, toolName }: Deliverable,
): Promise<void> {
  const { text, attachments } = queuedMessage(context, input)
  const { acknowledgement } = await steerRun(control, {
    operationId: deliveryOperationId(input),
    runId: input.runId,
    text: turnTranscriptText(text, attachments),
  })
  if (acknowledgement.outcome !== 'accepted' && acknowledgement.outcome !== 'already-applied')
    return
  await settleDelivered(context, input, toolName)
}

interface Deliverable {
  readonly input: QueuedInput
  readonly toolName: string
}

function deliverable(context: ExecutionRunPort, runId: string): Deliverable | undefined {
  const state = context.currentState()
  const run = state.runs.find((candidate) => candidate.id === runId)
  if (run?.backgroundWait === undefined || !isLiveRunStatus(run.status)) return undefined
  if (!run.capabilities.controls.steer || context.execution.steerRun === undefined) return undefined
  const input = state.queuedInputs.find((candidate) => candidate.runId === runId)
  return input === undefined ? undefined : { input, toolName: run.backgroundWait.toolName }
}
