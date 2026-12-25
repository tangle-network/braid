import type { BraidRun } from '../domain/state.js'
import type { ReplayPort } from './application-ports.js'
import { finishStoppedRun } from './run-controls.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'
import { hungLimitMs, hungRunnerReason } from './run-stall.js'

/** The code on a run Braid ended because its runner hung. */
const RUNNER_SILENT = 'RUNNER_SILENT'

/** The run is over, or its provider has not confirmed that it is, with what the run then says. */
type HungStop = 'stopped' | { readonly unconfirmed: string }

/**
 * The way out for a runner that hangs: a silent run would otherwise hold every later message of
 * its conversation until a person cancels it.
 *
 * `hung` says that the runner has been silent past the limit with no tool call running and no
 * question open. A message must also wait, and no background work may hold the run: without a
 * message the silence costs nobody anything. Braid then cancels the run through its provider and
 * ends it as `failed` only on the provider's word that nothing of it runs, so the waiting message
 * continues the same session. Without that word nothing starts: the runner may still be at work.
 *
 * Called between two reads of the run's stream, so no event of the run is applied meanwhile. One
 * silence is one operation. Asked again, the effect record answers from the provider's status and
 * never cancels twice, also after a restart of Braid between the request and its answer.
 */
export async function stopHungRun(
  context: ReplayPort,
  runId: string,
  hung: boolean,
): Promise<HungStop | undefined> {
  // A person's own cancel decides about the run.
  if (context.ledger.isCancellationPending(runId)) return undefined
  const run = context.findRun(runId)
  const operationId = `operation-hung-${runId}-${run.lastProviderSequence}`
  if (context.currentEffect(operationId) === undefined && !(hung && holdsMessage(context, run)))
    return undefined
  const { outcome, usage } = await context.executeControl({
    operationId,
    runId,
    control: 'cancel',
    reason: 'The runner went silent while a message waited',
    ...(run.providerSessionId === undefined ? {} : { providerSessionId: run.providerSessionId }),
    ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
    recovery: retainedExecutionRecoveryContext(run, context.currentState().workspace),
  })
  const confirmed = outcome === 'accepted' || outcome === 'already-applied'
  const reason = hungRunnerReason(
    hungLimitMs(context.execution),
    context.currentEffect(operationId)?.createdAt,
    confirmed,
  )
  if (!confirmed) return { unconfirmed: reason }
  await finishStoppedRun(context, run, { status: 'failed', error: RUNNER_SILENT, reason }, usage)
  return 'stopped'
}

function holdsMessage(context: ReplayPort, run: BraidRun): boolean {
  return (
    run.capabilities.controls.cancel &&
    context.execution.cancelRun !== undefined &&
    run.backgroundWait === undefined &&
    context.currentState().queuedInputs.some((entry) => entry.runId === run.id)
  )
}
