import { interactionHasSecretField } from './bounded-structured.js'
import type { BraidRun } from './entities-messages.js'
import type { BraidState } from './state.js'
import { terminalDetailWaits } from './terminal-attention.js'

/**
 * What a running conversation needs from its user.
 *
 * One source for every reader: the conversation list, the status line, `braid rpc` and the status
 * Braid reports to the terminal it runs in all read this, so a structured run that waits on an
 * interaction and a native terminal session whose runner sits at its own prompt are marked the
 * same way, in every running conversation at once.
 */
export type AttentionState = 'waiting' | 'working' | 'detached'

/**
 * Why a waiting run waits. `input` is a runner at its own prompt: a finished turn or a prompt
 * shown inside the runner's terminal, which Braid cannot answer for the user.
 */
export type AttentionNeed = 'permission' | 'question' | 'plan' | 'input'

export interface RunAttention {
  readonly runId: string
  readonly conversationId: string
  readonly branchId: string
  readonly state: AttentionState
  /** Present only while the run waits. */
  readonly need?: AttentionNeed
  /** The pending interaction `need` speaks of. A runner at its own prompt has none. */
  readonly interactionId?: string
  /** An answer the run waits for is secret, so only its own prompt may take it. */
  readonly secret?: true
  /** The runner's own terminal owns this run, so its prompt is answered there, after /attach. */
  readonly terminal: boolean
}

export interface AttentionSummary {
  readonly waiting: number
  readonly working: number
  readonly detached: number
}

/** A run whose runner owns its own terminal, started by /interactive. */
export function isNativeTerminalRun(run: Pick<BraidRun, 'retainedAdmission'>): boolean {
  return run.retainedAdmission?.phase.startsWith('interactive_') === true
}

/** Every active run's state, in the order the runs started. */
export function runAttention(state: BraidState): readonly RunAttention[] {
  return state.activeRuns.flatMap((active) => {
    const run = state.runs.find((candidate) => candidate.id === active.runId)
    if (run === undefined) return []
    const attention = attentionOf(run)
    return attention === undefined
      ? []
      : [
          {
            runId: String(run.id),
            conversationId: String(run.conversationId),
            branchId: String(run.branchId),
            ...attention,
            terminal: isNativeTerminalRun(run),
          },
        ]
  })
}

/** The most pressing state among one conversation's runs: waiting, then working, then detached. */
export function conversationAttention(
  runs: readonly RunAttention[],
  conversationId: string,
): RunAttention | undefined {
  const own = runs.filter((run) => run.conversationId === conversationId)
  return (
    own.find((run) => run.state === 'waiting') ??
    own.find((run) => run.state === 'working') ??
    own.find((run) => run.state === 'detached')
  )
}

export function attentionSummary(runs: readonly RunAttention[]): AttentionSummary {
  const count = (state: AttentionState): number => runs.filter((run) => run.state === state).length
  return { waiting: count('waiting'), working: count('working'), detached: count('detached') }
}

function attentionOf(
  run: BraidRun,
): Pick<RunAttention, 'state' | 'need' | 'interactionId' | 'secret'> | undefined {
  switch (run.status) {
    case 'waiting':
      return {
        state: 'waiting',
        ...needOf(run),
        ...(run.interactions.some(
          ({ status, request }) => status === 'pending' && interactionHasSecretField(request),
        )
          ? { secret: true as const }
          : {}),
      }
    case 'detached':
      return leftAtPrompt(run) ? { state: 'waiting', need: 'input' } : { state: 'detached' }
    case 'reconnecting':
      // An attached session says nothing new until its runner does: what it last said holds.
      return leftAtPrompt(run) ? { state: 'waiting', need: 'input' } : { state: 'working' }
    case 'prepared':
    case 'starting':
    case 'running':
    case 'streaming':
    case 'cancelling':
      return { state: 'working' }
    default:
      return undefined
  }
}

/**
 * A native terminal session whose runner was last seen at its own prompt, or exited. The runner
 * stays there until its user attaches and types, so the run still waits. Braid keeps reading a
 * session it detached in this process, so a turn that ends after the user left is seen; a session
 * no process reads says what its journal last recorded.
 */
function leftAtPrompt(run: BraidRun): boolean {
  if (!isNativeTerminalRun(run)) return false
  const observed = run.activity.findLast(
    (item) => item.type === 'status' && item.detail?.startsWith('TERMINAL_') === true,
  )
  return terminalDetailWaits(observed?.detail, true)
}

/** Need and ID come from one interaction, so whoever answers it knows which one was shown. */
function needOf(run: BraidRun): Pick<RunAttention, 'need' | 'interactionId'> {
  const request = run.interactions.find(({ status }) => status === 'pending')?.request
  if (request === undefined) return { need: 'input' }
  const { id: interactionId, kind } = request
  const named = kind === 'permission' || kind === 'question' || kind === 'plan'
  return { need: named ? kind : 'input', interactionId }
}
