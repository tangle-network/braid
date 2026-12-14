import { canonicalDigest } from '../domain/canonical.js'
import {
  parseRunnerCommands,
  type RunnerCommand,
  runnerCommandsForBranch,
} from '../domain/runner-commands.js'
import type { BraidState } from '../domain/state.js'
import type { ExecutionRunPort } from './application-ports.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'

/** The list is a convenience beside the run; a provider that stalls must not hold the queue. */
const RUNNER_COMMANDS_TIMEOUT_MS = 5_000

type Run = BraidState['runs'][number]

/**
 * After a run ends, ask its provider which slash commands the runner advertises for the run's
 * session and journal the answer when it differs from the list already shown. A provider with
 * no list, or one that fails to answer, leaves the earlier record as it was.
 */
export async function recordRunnerCommands(
  context: Pick<ExecutionRunPort, 'execution' | 'currentState' | 'commitAndWait'>,
  run: Run,
): Promise<void> {
  if (context.execution.runnerCommands === undefined || run.providerSessionId === undefined) return
  let commands: readonly RunnerCommand[]
  try {
    commands = parseRunnerCommands(
      await context.execution.runnerCommands({
        runId: run.id,
        providerSessionId: run.providerSessionId,
        ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
        ...retainedExecutionRecoveryContext(run, context.currentState().workspace),
        signal: AbortSignal.timeout(RUNNER_COMMANDS_TIMEOUT_MS),
      }),
    )
  } catch {
    return
  }
  const shown = runnerCommandsForBranch(context.currentState(), run.conversationId, run.branchId)
  if (canonicalDigest(shown) === canonicalDigest(commands)) return
  await context.commitAndWait({ kind: 'run.commands.advertised', runId: run.id, commands })
}
