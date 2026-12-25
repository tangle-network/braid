import { sentMessagePart } from '../domain/sent-message.js'
import { isLiveRunStatus, type QueuedInput } from '../domain/state.js'
import { turnTranscriptText } from '../domain/turn-input.js'
import type { ControlPort, ExecutionRunPort } from './application-ports.js'
import { steerRun } from './run-controls.js'
import { drainQueue } from './run-execution.js'
import { commitWhile } from './run-guarded-commit.js'

/**
 * Hands the oldest waiting message to a run whose model is idle and which only background work
 * still holds open.
 *
 * The runner's process and session are the ones the run already has, so the message is answered
 * with their memory while the work goes on, however long that takes. A message sent while the
 * model works waits for the end of its turn, as before. One message goes at a time: the answer to
 * it ends the wait, so the next message goes when the model is idle again, in the order sent.
 *
 * A message the provider refuses or does not confirm stays queued. The operation keeps its
 * identifier, so asking again about an unconfirmed one cannot run it twice.
 */
export async function deliverToHeldRun(
  context: ExecutionRunPort,
  control: ControlPort,
  runId: string,
): Promise<void> {
  const next = deliverable(context, runId)
  if (next === undefined || !context.ledger.claimQueueDrain(next.input.operationId)) return
  const { input, toolName } = next
  try {
    const text = turnTranscriptText(input.text, input.attachments)
    const { acknowledgement } = await steerRun(control, {
      operationId: `${input.operationId}:deliver`,
      runId,
      text,
    })
    if (acknowledgement.outcome === 'accepted' || acknowledgement.outcome === 'already-applied')
      await commitWhile(
        context,
        [
          {
            kind: 'run.part.updated',
            runId,
            part: sentMessagePart(`${input.operationId}:sent`, text, toolName),
            provider: {
              eventId: `${input.operationId}:sent`,
              providerSequence: context.findRun(runId).lastProviderSequence,
            },
          },
          { kind: 'run.queue.removed', runId, operationId: input.operationId },
        ],
        (state) => state.queuedInputs.some((entry) => entry.operationId === input.operationId),
      )
  } finally {
    context.ledger.releaseQueueDrain(input.operationId)
  }
  // The run may have ended while the provider was asked. Its end found this message taken and
  // left the queue alone, so the queue goes on from here.
  if (context.isTerminal(context.findRun(runId).status)) await drainQueue(context)
}

function deliverable(
  context: ExecutionRunPort,
  runId: string,
): { readonly input: QueuedInput; readonly toolName: string } | undefined {
  const state = context.currentState()
  const run = state.runs.find((candidate) => candidate.id === runId)
  if (run?.backgroundWait === undefined || !isLiveRunStatus(run.status)) return undefined
  if (!run.capabilities.controls.steer || context.execution.steerRun === undefined) return undefined
  const input = state.queuedInputs.find((candidate) => candidate.runId === runId)
  return input === undefined ? undefined : { input, toolName: run.backgroundWait.toolName }
}
