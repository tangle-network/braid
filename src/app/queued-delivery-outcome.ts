import type { QueuedInput } from '../domain/state.js'
import { turnTranscriptText } from '../domain/turn-input.js'
import { STEER_NOT_LIVE } from '../ports/execution.js'
import type { ExecutionAccess, LedgerAccess, StateReader } from './application-ports.js'
import { deliveryOperationId, queuedMessage } from './queued-input.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'
import { STALLED, statusTimeoutMs, withinDeadline } from './run-stall.js'

/**
 * Asks what became of a delivery whose answer was lost, by asking for the same operation again.
 *
 * A provider keeps one outcome for each operation ID, so the runner reads the message once however
 * often it is asked. `never-arrived` is certain: the run takes no input any more, and the provider
 * now holds that answer for the operation, so a first request that is still on its way cannot take
 * effect either. Any other refusal can speak of the second request alone, so it proves nothing.
 * Nor can a masked copy be asked for: the provider would take it for a different message.
 */
export async function askDelivery(
  context: StateReader & ExecutionAccess & LedgerAccess,
  input: QueuedInput,
): Promise<'delivered' | 'never-arrived' | 'unknown'> {
  const { text, attachments, masked } = queuedMessage(context, input)
  const run = context.findRun(input.runId)
  if (masked || run.controlRef === undefined || context.execution.steerRun === undefined)
    return 'unknown'
  const operationId = deliveryOperationId(input)
  const began = performance.now()
  const answer = await withinDeadline(
    context.execution
      .steerRun({
        ...retainedExecutionRecoveryContext(run, context.currentState().workspace),
        runId: run.id,
        operationId,
        text: turnTranscriptText(text, attachments),
        controlRef: run.controlRef,
        ...(run.providerSessionId === undefined
          ? {}
          : { providerSessionId: run.providerSessionId }),
      })
      .catch(() => undefined),
    statusTimeoutMs(context.execution),
  )
  console.log(`ASKED ${Math.round(performance.now() - began)} ms ${String(answer === STALLED ? 'STALLED' : answer?.outcome)} run ${run.status}`)
  if (answer === undefined || answer === STALLED || answer.operationId !== operationId)
    return 'unknown'
  if (answer.outcome === 'accepted' || answer.outcome === 'already-applied') return 'delivered'
  return answer.outcome === 'rejected' && answer.detail === STEER_NOT_LIVE
    ? 'never-arrived'
    : 'unknown'
}
