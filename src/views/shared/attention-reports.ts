import type { BraidViewModel, ConversationAttentionView, RunView } from './models.js'
import { sanitizeTitle } from './sanitize.js'

/**
 * What Braid tells programs that cannot see its screen. Both reports are projections of the same
 * attention state the conversation list and the status line draw: a state file a supervisor reads
 * (`braid-state.json` beside the configuration) and the Program Status Protocol records (OSC 7501)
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
   * `error` is one line and holds no transcript, prompt or tool output.
   */
  readonly run: {
    readonly id: string
    readonly status: 'running' | 'completed' | 'failed' | 'cancelled'
    readonly error: string | null
  } | null
  /** Present while the reported run waits for its user; `input` is a runner at its own prompt. */
  readonly attention: {
    readonly kind: 'permission' | 'question' | 'plan' | 'input'
    readonly since: string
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
 * The state file's content. `since` is when the caller first saw the reported run wait for this
 * need; the file carries it so a reader can tell a fresh request from an old one.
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
          },
    attention:
      waiting === undefined
        ? null
        : { kind: waiting.need ?? 'input', since: since(`${waiting.runId}:${waiting.need}`) },
  }
}

/** What changes in a lane state; `at` alone is no change. */
export function laneStateKey(state: LaneState): string {
  return JSON.stringify([state.conversation, state.run, state.attention?.kind ?? null])
}

/** One Program Status Protocol record; the root record has the empty id. */
export interface ProgramStatusRecord {
  readonly state: 'idle' | 'working' | 'done' | 'blocked' | 'error'
  /** With `blocked` only. A runner at its own prompt has no kind: the terminal cannot answer it. */
  readonly kind?: 'permission' | 'question'
  readonly title?: string
  readonly msg?: string
}

const APP = 'braid'
const OSC = '\u001b]7501;'
const ST = '\u001b\\'

function blockedKind(need: ConversationAttentionView['need']): ProgramStatusRecord['kind'] {
  // A plan waits for approval, as a permission does.
  if (need === 'permission' || need === 'plan') return 'permission'
  return need === 'question' ? 'question' : undefined
}

function recordFor(attention: ConversationAttentionView, msg: string): ProgramStatusRecord {
  if (attention.state !== 'waiting') return { state: 'working', msg }
  const kind = blockedKind(attention.need)
  return { state: 'blocked', ...(kind === undefined ? {} : { kind }), msg }
}

/** A record id segment: the protocol allows 32 of `[A-Za-z0-9_.+-]`. */
function segment(id: string): string {
  return id.replace(/[^A-Za-z0-9_.+-]/gu, '').slice(-32) || 'conversation'
}

/**
 * Every record Braid holds on its terminal: the root record says what Braid as a whole needs, and
 * one record under `c/` per conversation with an active run says which conversation it is.
 */
export function programStatusRecords(
  view: BraidViewModel,
): ReadonlyMap<string, ProgramStatusRecord> {
  const records = new Map<string, ProgramStatusRecord>()
  const running = view.conversations.flatMap((conversation) =>
    conversation.attention === undefined
      ? []
      : [{ conversation, attention: conversation.attention }],
  )
  const waiting = running.filter(({ attention }) => attention.state === 'waiting')
  const first = waiting[0]
  if (first !== undefined) {
    const msg =
      waiting.length === 1
        ? `waiting for you: ${first.conversation.title}`
        : `${waiting.length} conversations waiting for you`
    records.set('', recordFor(first.attention, msg))
  } else if (running.length > 0) {
    records.set('', {
      state: 'working',
      msg: running.length === 1 ? 'working' : `${running.length} conversations working`,
    })
  } else if (view.status === 'failed' || view.status === 'expired') {
    records.set('', { state: 'error', msg: 'the last run failed' })
  } else if (view.status === 'completed') {
    records.set('', { state: 'done', msg: 'the last run finished' })
  } else records.set('', { state: 'idle' })
  for (const { conversation, attention } of running) {
    records.set(`c/${segment(conversation.id)}`, {
      ...recordFor(attention, attention.state === 'waiting' ? 'waiting for you' : 'working'),
      title: conversation.title,
    })
  }
  return records
}

/** Base64 of one line of text within the protocol's decoded size limit. */
function encoded(text: string, maxBytes: number): string {
  let line = oneLine(text) ?? ''
  while (Buffer.byteLength(line, 'utf8') > maxBytes) line = line.slice(0, -1)
  return Buffer.from(line, 'utf8').toString('base64')
}

function report(id: string, record: ProgramStatusRecord): string {
  const pairs = [
    `state=${record.state}`,
    ...(id === '' ? [] : [`id=${id}`]),
    ...(record.kind === undefined ? [] : [`kind=${record.kind}`]),
    `app=${APP}`,
    ...(record.title === undefined ? [] : [`title=${encoded(record.title, 180)}`]),
    ...(record.msg === undefined ? [] : [`msg=${encoded(record.msg, 240)}`]),
  ]
  return `${OSC}${pairs.join(':')}${ST}`
}

/**
 * The reports that bring a terminal from what it was last told to `next`. Each report replaces
 * its record, so only records that changed are sent, and a record with no conversation left
 * behind it is cleared.
 */
export function programStatusReports(
  sent: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, ProgramStatusRecord>,
): { readonly reports: readonly string[]; readonly sent: ReadonlyMap<string, string> } {
  const reports: string[] = []
  const now = new Map<string, string>()
  for (const [id, record] of next) {
    const value = report(id, record)
    now.set(id, value)
    if (sent.get(id) !== value) reports.push(value)
  }
  for (const id of sent.keys()) {
    if (!now.has(id)) reports.push(`${OSC}state=clear:id=${id}${ST}`)
  }
  return { reports, sent: now }
}

/** Removes every record Braid reported, for when it leaves the terminal. */
export const PROGRAM_STATUS_CLEAR = `${OSC}state=clear${ST}`
