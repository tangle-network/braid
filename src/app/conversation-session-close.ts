import { isNativeTerminalRun } from '../domain/attention.js'
import type { BraidState } from '../domain/state.js'
import type { ExecutionPort } from '../ports/execution.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'
import { isTerminal } from './run-status.js'

type CloseSessionInput = Parameters<NonNullable<ExecutionPort['closeSession']>>[0]

/** A provider that does not answer must not hold a deletion longer than this. */
const CLOSE_SESSION_TIMEOUT_MS = 10_000

/**
 * The provider sessions only this conversation uses, each named by its last run, which is the
 * run a provider needs to prove the session has ended. Read before the deletion is journaled:
 * the journal drops the conversation's runs with the conversation.
 */
export function conversationProviderSessions(
  state: Pick<BraidState, 'runs' | 'workspace'>,
  conversationId: string,
): readonly CloseSessionInput[] {
  const elsewhere = new Set<string>()
  const last = new Map<string, CloseSessionInput>()
  for (const run of state.runs) {
    const providerSessionId = run.providerSessionId
    if (providerSessionId === undefined) continue
    if (run.conversationId !== conversationId) {
      elsewhere.add(providerSessionId)
      continue
    }
    if (run.controlRef === undefined) continue
    last.set(providerSessionId, {
      runId: run.id,
      providerSessionId,
      controlRef: run.controlRef,
      ...retainedExecutionRecoveryContext(run, state.workspace),
    })
  }
  return [...last.values()].filter((session) => !elsewhere.has(session.providerSessionId))
}

/** How many ended terminal sessions a start asks the provider about: the most recent ones. */
const ENDED_TERMINAL_SESSIONS_CHECKED = 10

/**
 * The terminal sessions whose run the journal shows ended, most recent last. Braid created an
 * environment for each and releases it where the run ends. A run that ended where it could not
 * be released (found ended when Braid started, or ended by a process that died first) still
 * holds one, and nothing on Braid's screen shows it any more.
 */
export function endedTerminalSessions(
  state: Pick<BraidState, 'runs' | 'workspace'>,
): readonly CloseSessionInput[] {
  const open = new Set<string>()
  const ended: CloseSessionInput[] = []
  for (const run of state.runs) {
    const providerSessionId = run.providerSessionId
    if (providerSessionId === undefined) continue
    if (!isTerminal(run.status) || run.status === 'unknown') {
      open.add(providerSessionId)
      continue
    }
    if (run.controlRef === undefined || !isNativeTerminalRun(run)) continue
    ended.push({
      runId: run.id,
      providerSessionId,
      controlRef: run.controlRef,
      ...retainedExecutionRecoveryContext(run, state.workspace),
    })
  }
  return ended
    .filter((session) => !open.has(session.providerSessionId))
    .slice(-ENDED_TERMINAL_SESSIONS_CHECKED)
}

/**
 * Ask the provider to release each session. The deletion is already durable when this runs, and
 * a provider that is unreachable or has let the session go must not undo it, so a failed close
 * is left to the provider's own cleanup.
 */
export async function closeProviderSessions(
  execution: Pick<ExecutionPort, 'closeSession'> | undefined,
  sessions: readonly CloseSessionInput[],
): Promise<void> {
  if (execution?.closeSession === undefined || sessions.length === 0) return
  const close = execution.closeSession.bind(execution)
  const signal = AbortSignal.timeout(CLOSE_SESSION_TIMEOUT_MS)
  await Promise.allSettled(sessions.map((session) => close({ ...session, signal })))
}
