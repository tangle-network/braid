import { canonicalDigest } from '../domain/canonical.js'
import {
  parseRunnerCommands,
  type RunnerCommand,
  runnerCommandsForBranch,
} from '../domain/runner-commands.js'
import type { BraidState } from '../domain/state.js'
import type { ExecutionRunPort } from './application-ports.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'

/**
 * How long a provider may take to list. A Bridge answers for Claude Code by starting a
 * short-lived runner and allows that 15 s; the caller reads the list beside the queue, never
 * ahead of it, so the wait delays no turn.
 */
const RUNNER_COMMANDS_TIMEOUT_MS = 15_000

type Run = BraidState['runs'][number]

/**
 * After a run ends, ask its provider which slash commands the runner advertises for the run's
 * session and journal the answer when it differs from the list already shown. A session whose
 * list is recorded is not asked again: answering can cost the provider a runner start. A
 * provider with no list, or one that fails to answer, leaves no record, and the next run that
 * ends in the session asks again.
 */
export async function recordRunnerCommands(
  context: Pick<ExecutionRunPort, 'execution' | 'currentState' | 'commitAndWait'>,
  run: Run,
): Promise<void> {
  if (context.execution.runnerCommands === undefined || run.providerSessionId === undefined) return
  if (sessionListRecorded(context.currentState(), run.providerSessionId)) return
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
  if (canonicalDigest(shown.commands) === canonicalDigest(commands)) return
  await context.commitAndWait({ kind: 'run.commands.advertised', runId: run.id, commands })
}

function sessionListRecorded(state: Pick<BraidState, 'runs'>, providerSessionId: string): boolean {
  return state.runs.some(
    (run) => run.providerSessionId === providerSessionId && run.runnerCommands !== undefined,
  )
}
