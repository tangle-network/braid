import { NO_RECORDED_PROVIDER_CAUSE } from '../../domain/provider-values.js'
import type { BraidViewModel, ConversationAttentionView, RunView } from './models.js'
import { sanitizeNotification, sanitizeTitle } from './sanitize.js'

/**
 * What Braid tells programs that cannot see its screen. Both reports are projections of the same
 * attention state the conversation list and the status line draw: a state file a supervisor reads
 * (`braid-state.json` beside the configuration) and the Program Status Protocol record (OSC 7501)
 * a terminal keeps for the tab Braid runs in.
 */

type Waiting = ConversationAttentionView & { readonly conversationId: string }

export interface LaneState {
  readonly schema: 'braid.lane-state.v1'
  /** When this state was written, UTC. */
  readonly at: string
  /** The reported run's conversation, or the open conversation when no run exists. */
  readonly conversation: string
  /**
   * The run that needs its user first, else the open conversation's active run, else its last run.
   * A failed run carries `error`, its failure code when its provider gave one, and `reason`, the
   * cause its transcript shows, or null when none was recorded. Each is one line and holds no
   * transcript, prompt or tool output.
   */
  readonly run: {
    readonly id: string
    readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
    readonly error: string | null
    readonly reason: string | null
  } | null
  /** Present while the reported run waits for its user; `input` is a runner at its own prompt. */
  readonly attention: {
    readonly kind: 'permission' | 'question' | 'plan' | 'input'
    readonly since: string
    /** The answer is secret: a supervisor opens Braid for it and never sends it as a message. */
    readonly secret?: true
  } | null
}

/** The run a supervisor hears about: who waits first, then what the open conversation does. */
function reportedRun(view: BraidViewModel): { run?: RunView; waiting?: Waiting; id?: string } {
  const active = view.attention?.runs ?? []
  const own = (run: Waiting): boolean => run.conversationId === view.conversationId
  const waiting =
    active.find((run) => run.state === 'waiting' && own(run)) ??
    active.find((run) => run.state === 'waiting')
  const chosen = waiting ?? active.find(own)
  if (chosen !== undefined) {
    const run = view.runs.find((candidate) => candidate.id === chosen.runId)
    return {
      id: chosen.runId,
      ...(run === undefined ? {} : { run }),
      ...(waiting === undefined ? {} : { waiting }),
    }
  }
  const last = view.runs.findLast(
    (run) => run.conversationId === undefined || run.conversationId === view.conversationId,
  )
  return last === undefined ? {} : { run: last, id: last.id }
}

type LaneRunStatus = NonNullable<LaneState['run']>['status']

function laneRunStatus(status: RunView['status'] | undefined): LaneRunStatus {
  switch (status) {
    case 'completed':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
    case 'expired':
    case 'unknown':
    case 'storage-failure':
      return 'failed'
    default:
      return 'running'
  }
}

/** One bounded line another program can show: secrets redacted, no control characters. */
function oneLine(text: string | undefined): string | null {
  if (text === undefined) return null
  const clean = sanitizeTitle(text).replace(/\s+/gu, ' ').trim()
  return clean === '' ? null : clean
}

/**
 * Why a failed run ended, in the words its transcript shows. A code alone is no cause: a reader
 * that gets null knows the provider recorded none, and need not parse a sentence to learn it.
 */
function failureReason(run: RunView | undefined): string | null {
  const detail = run?.outcomeDetail
  if (detail === undefined || detail.startsWith(NO_RECORDED_PROVIDER_CAUSE)) return null
  const clean = sanitizeNotification(detail).replace(/\s+/gu, ' ').trim()
  return clean === '' ? null : clean
}

/**
 * The state file's content. `since` is when the caller first saw the reported run wait for this
 * interaction. A reader tells one request from the next by it: a run can ask a second question of
 * the same kind without working in between.
 */
export function laneStateFor(
  view: BraidViewModel,
  at: string,
  since: (key: string) => string,
): LaneState {
  const { run, waiting, id } = reportedRun(view)
  const failed = laneRunStatus(run?.status) === 'failed'
  return {
    schema: 'braid.lane-state.v1',
    at,
    conversation: waiting?.conversationId ?? run?.conversationId ?? view.conversationId,
    run:
      id === undefined
        ? null
        : {
            id,
            status: laneRunStatus(run?.status),
            error: failed ? (oneLine(run?.error) ?? 'failed') : null,
            reason: failed ? failureReason(run) : null,
          },
    attention:
      waiting === undefined
        ? null
        : {
            kind: waiting.need ?? 'input',
            since: since(
              JSON.stringify([waiting.runId, waiting.need, waiting.interactionId ?? null]),
            ),
            ...(waiting.secret ? { secret: true as const } : {}),
          },
  }
}

/** What changes in a lane state; `at` alone is no change. */
export function laneStateKey(state: LaneState): string {
  return JSON.stringify([
    state.conversation,
    state.run,
    state.attention?.kind ?? null,
    state.attention?.since ?? null,
    state.attention?.secret ?? false,
  ])
}

/**
 * What Braid as a whole needs, as the one Program Status Protocol record (OSC 7501) the terminal
 * library reports. The library owns the wire format, asks the terminal whether it knows the
 * protocol, and removes the record while Braid does not hold the screen.
 */
export interface ProgramStatusRecord {
  readonly state: 'idle' | 'working' | 'done' | 'blocked' | 'error'
  readonly app: 'braid'
  /** With `blocked` only. A runner at its own prompt has no kind: the terminal cannot answer it. */
  readonly kind?: 'permission' | 'question'
  /** One line a tab or a notification can show; it names a conversation, never its content. */
  readonly message?: string
}

function blockedKind(need: ConversationAttentionView['need']): ProgramStatusRecord['kind'] {
  // A plan waits for approval, as a permission does.
  if (need === 'permission' || need === 'plan') return 'permission'
  return need === 'question' ? 'question' : undefined
}

export function programStatusFor(view: BraidViewModel): ProgramStatusRecord {
  const record = (
    state: ProgramStatusRecord['state'],
    message?: string,
    kind?: ProgramStatusRecord['kind'],
  ): ProgramStatusRecord => {
    const line = oneLine(message)
    return {
      state,
      app: 'braid',
      ...(kind === undefined ? {} : { kind }),
      ...(line === null ? {} : { message: line }),
    }
  }
  const running = view.conversations.flatMap((conversation) =>
    conversation.attention === undefined
      ? []
      : [{ conversation, attention: conversation.attention }],
  )
  const waiting = running.filter(({ attention }) => attention.state === 'waiting')
  const first = waiting[0]
  if (first !== undefined) {
    const message =
      waiting.length === 1
        ? `waiting for you: ${first.conversation.title}`
        : `${waiting.length} conversations waiting for you`
    return record('blocked', message, blockedKind(first.attention.need))
  }
  if (running.length > 0)
    return record(
      'working',
      running.length === 1 ? 'working' : `${running.length} conversations working`,
    )
  if (view.status === 'failed' || view.status === 'expired')
    return record('error', 'the last run failed')
  if (view.status === 'completed') return record('done', 'the last run finished')
  return record('idle')
}

/** What changes in a record. */
export function programStatusKey(record: ProgramStatusRecord): string {
  return JSON.stringify([record.state, record.kind ?? null, record.message ?? null])
}
