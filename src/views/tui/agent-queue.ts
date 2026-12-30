import { Input } from '@earendil-works/pi-tui/dist/components/input.js'
import { matchesKey } from '@earendil-works/pi-tui/dist/keys.js'
import { truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui/dist/utils.js'
import type {
  AgentAction,
  AgentIntent,
  AgentQueue,
  AgentRow,
  AgentSourceIssue,
} from '../../domain/agent-attention.js'
import { redactSensitiveText } from '../../domain/secret-sanitizer.js'
import { oneLine } from '../../domain/text.js'
import { MaskedSecretInput } from './secret-input.js'
import type { BraidTheme } from './theme.js'

interface QueueActions {
  readonly dispatch: (intent: AgentIntent) => void
  readonly operationId: () => string
  readonly redraw: () => void
  readonly refresh: () => void
  readonly quit: () => void
  readonly conversation: () => void
}

type OwnerSection = 'Asks you' | 'Your turn'

function ownerSection(row: AgentRow): OwnerSection | undefined {
  if (row.waitsOn?.kind !== 'owner') return undefined
  if (row.state === 'needs-you') return 'Asks you'
  if (row.state === 'idle' && row.reason === 'turn-ended') return 'Your turn'
  return undefined
}

/** The owner wrote to this agent after its wait began, so the ask may already be answered. */
function answeredSince(row: AgentRow): boolean {
  return (
    row.ownerRepliedAt !== undefined &&
    row.since !== null &&
    Date.parse(row.ownerRepliedAt) >= Date.parse(row.since)
  )
}

interface QueueLine {
  readonly section?: OwnerSection | 'Supervisors'
  readonly key: string
  readonly title: string
  readonly row?: AgentRow
  readonly supervisor?: string
  readonly count: number
}

type Prompt = { kind: 'answer' | 'cancel'; row: AgentRow } | { kind: 'search' }

const SECRET_ANSWER = 'This answer is secret. Open the agent and type it there.'

const answerCopy = {
  'answers-question': { label: 'Answer question', hint: 'Enter answers the pending question' },
  'follow-up': { label: 'Send follow-up', hint: 'Enter queues text for after this turn' },
  steer: { label: 'Steer', hint: 'Enter steers the running turn' },
  unknown: { label: 'Send message', hint: 'Enter sends · delivery timing unknown' },
} as const

function waitLabel(since: string | null): string {
  if (!since) return ''
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60_000))
  if (minutes < 1) return '<1m'
  if (minutes < 60) return minutes + 'm'
  if (minutes < 1440) return Math.floor(minutes / 60) + 'h'
  return Math.floor(minutes / 1440) + 'd'
}

function sourceFix(issue: AgentSourceIssue): string[] {
  const lines = [`${issue.name} · ${issue.reason}`]
  if (issue.command) {
    const host = issue.name.replace(/ (?:sessions|fleet)$/u, '')
    const where = issue.command.startsWith('ssh ') ? 'From this machine' : `On ${host}`
    lines.push(`${where}: ${issue.command}`)
  }
  return lines.map((line) => redactSensitiveText(line))
}

export class AgentQueueScreen {
  #queue: AgentQueue = { rows: [], loading: [], unavailable: [] }
  #selected: string | undefined
  #query = ''
  #group: string | undefined
  #all = false
  #prompt: Prompt | undefined
  #input = new Input()
  #answer: MaskedSecretInput | undefined
  #notice = ''
  /** What earlier actions came to, each on its own line until the operator acts again. */
  #receipts: string[] = []
  /** The answer in flight, kept so one that was not sent goes back into the composer. */
  #sending = ''
  #sourceOffset: number | undefined
  #busy = false
  focused = false
  constructor(
    readonly theme: BraidTheme,
    readonly height: () => number,
    readonly actions: QueueActions,
  ) {}

  setQueue(queue: AgentQueue): void {
    for (const { id, nativeSession } of queue.rows) {
      if (!nativeSession) continue
      if (this.#selected === nativeSession.id) this.#selected = id
      if (this.#group === nativeSession.id) this.#group = id
    }
    this.#queue = queue
    this.actions.redraw()
  }

  /** `unsent`: the action had no effect, so a typed answer is still the operator's to send. */
  notice(message: string, unsent = false): void {
    this.#busy = false
    const row = this.#queue.rows.find(({ id }) => id === this.#selected)
    if (unsent && this.#sending && row?.actions.includes('answer'))
      this.#compose(row, this.#sending)
    this.#sending = ''
    this.#notice = this.#line(message)
    this.actions.redraw()
  }

  receipt(message: string): void {
    this.#receipts.push(this.#line(message))
    this.actions.redraw()
  }

  #line(message: string): string {
    return oneLine(redactSensitiveText(message), 200) ?? ''
  }

  #notices(): string[] {
    return this.#notice ? [...this.#receipts, this.#notice] : this.#receipts
  }

  #compose(row: AgentRow, draft = ''): void {
    this.#prompt = { kind: 'answer', row }
    this.#answer = new MaskedSecretInput({
      onSubmit: (bytes) => {
        this.#answer = undefined
        this.#prompt = undefined
        try {
          const text = new TextDecoder().decode(bytes).trim()
          if (text) this.#act(row, 'answer', text)
        } finally {
          bytes.fill(0)
        }
      },
    })
    if (draft) this.#answer.handleInput(draft)
  }

  #sourceIssues(): readonly AgentSourceIssue[] {
    const issues = new Map(this.#queue.sourceIssues?.map((issue) => [issue.name, issue]))
    return this.#queue.unavailable.map(
      (name) => issues.get(name) ?? { name, reason: 'Unavailable' },
    )
  }

  #renderSources(width: number): string[] {
    const issues = this.#sourceIssues()
    const w = Math.max(1, width)
    const header = this.theme.brand(`Unavailable sources · ${issues.length}`)
    const body = issues.flatMap((issue, i) => [
      ...(i ? [''] : []),
      ...sourceFix(issue).flatMap((line) => wrapTextWithAnsi(line, w)),
    ])
    if (!body.length) body.push('All sources are available')
    const notices = this.#notices()
    const count = Math.max(1, this.height() - 2 - notices.length)
    const offset = Math.max(0, Math.min(this.#sourceOffset ?? 0, body.length - count))
    this.#sourceOffset = offset
    const scroll = body.length > count ? '↑↓ scroll · ' : ''
    return [
      header,
      ...body.slice(offset, offset + count),
      ...notices,
      this.theme.muted(scroll + 'Esc back · r refresh'),
    ].map((line) => truncateToWidth(line, w, '…'))
  }

  #ownerView(): boolean {
    return !this.#all && !this.#group && !this.#query.trim()
  }

  #list(): QueueLine[] {
    const { rows } = this.#queue
    const groups = new Map<string, number>()
    for (const row of rows) {
      if (row.waitsOn?.kind === 'supervisor')
        groups.set(row.waitsOn.id, (groups.get(row.waitsOn.id) ?? 0) + 1)
    }
    const query = this.#query.trim().toLowerCase()
    const ownerView = this.#ownerView()
    const lines: QueueLine[] = []
    for (const row of rows) {
      if (this.#group && (row.waitsOn?.kind !== 'supervisor' || row.waitsOn.id !== this.#group))
        continue
      const section = ownerView ? ownerSection(row) : undefined
      if (ownerView && !section) continue
      if (
        query &&
        ![
          row.id,
          row.title,
          row.place,
          row.state,
          row.reason,
          row.source,
          row.nativeSessionId,
          row.nativeSession?.id,
          row.nativeSession?.title,
        ].some((field) => field?.toLowerCase().includes(query))
      )
        continue
      lines.push({
        key: row.id,
        row,
        title: row.title,
        count: groups.get(row.id) ?? 0,
        ...(section ? { section } : {}),
      })
      groups.delete(row.id)
    }
    if (ownerView) {
      lines.sort((a, b) => {
        if (a.section !== b.section) return a.section === 'Asks you' ? -1 : 1
        const left = a.row?.since ? Date.parse(a.row.since) : Infinity
        const right = b.row?.since ? Date.parse(b.row.since) : Infinity
        return left - right || a.title.localeCompare(b.title) || a.key.localeCompare(b.key)
      })
      const titles = new Map(rows.map((row) => [row.id, row.title]))
      for (const [id, count] of [...groups].sort(([left], [right]) => left.localeCompare(right))) {
        lines.push({
          key: '\0' + id,
          supervisor: id,
          title: titles.get(id) ?? id,
          count,
          section: 'Supervisors',
        })
      }
    }
    return lines
  }

  #act(row: AgentRow, kind: AgentAction, text = ''): void {
    if (!row.actions.includes(kind)) {
      this.notice('This source offers no ' + kind + ' action')
      return
    }
    this.#selected = row.id
    const operationId = this.actions.operationId()
    this.#busy = true
    this.#receipts = []
    this.#sending = text
    this.#notice =
      kind === 'answer'
        ? 'Waiting for delivery receipt…'
        : kind === 'cancel'
          ? 'Waiting for cancellation receipt…'
          : 'Opening terminal…'
    this.actions.dispatch(
      kind === 'answer'
        ? { kind, id: row.id, binding: row.binding, operationId, text }
        : { kind, id: row.id, binding: row.binding, operationId },
    )
  }

  handleInput(data: string): void {
    if (this.#busy) return
    if (this.#sourceOffset !== undefined) {
      if (matchesKey(data, 'escape') || data === '!') this.#sourceOffset = undefined
      else if (data === 'q' || matchesKey(data, 'ctrl+c')) this.actions.quit()
      else if (data === 'r') this.actions.refresh()
      else if (matchesKey(data, 'down') || data === 'j') this.#sourceOffset++
      else if (matchesKey(data, 'up') || data === 'k') this.#sourceOffset--
      else if (matchesKey(data, 'pageDown')) this.#sourceOffset += Math.max(1, this.height() - 3)
      else if (matchesKey(data, 'pageUp')) this.#sourceOffset -= Math.max(1, this.height() - 3)
      else if (matchesKey(data, 'home')) this.#sourceOffset = 0
      else if (matchesKey(data, 'end')) this.#sourceOffset = Number.MAX_SAFE_INTEGER
    } else if (this.#prompt) {
      const prompt = this.#prompt
      if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
        this.dispose()
        this.#prompt = undefined
      } else if (prompt.kind === 'answer') {
        this.#answer?.handleInput(data)
      } else if (prompt.kind === 'cancel') {
        if (data === 'y') {
          this.#prompt = undefined
          this.#act(prompt.row, 'cancel')
        }
        if (data === 'n') this.#prompt = undefined
      } else if (matchesKey(data, 'enter')) {
        this.#query = this.#input.getValue().trim()
        this.#prompt = undefined
      } else {
        this.#input.handleInput(data)
        if (prompt.kind === 'search') this.#query = this.#input.getValue()
      }
    } else {
      const rows = this.#list()
      const index = Math.max(
        0,
        rows.findIndex((line) => line.key === this.#selected),
      )
      const line = rows[index]
      const row = line?.row
      if (data === 'q' || matchesKey(data, 'ctrl+c')) this.actions.quit()
      else if (data === '!' && this.#queue.unavailable.length) this.#sourceOffset = 0
      else if (data === 't' && this.#ownerView()) {
        const firstTurn = rows.find((item) => item.section === 'Your turn')
        if (firstTurn) this.#selected = firstTurn.key
      } else if (data === 'v') {
        this.#all = Boolean(this.#group || this.#query || !this.#all)
        this.#group = undefined
        this.#query = ''
      } else if (data === 'r') this.actions.refresh()
      else if (data === 'n') {
        this.#busy = true
        this.actions.conversation()
      } else if (data === '/') {
        this.#group = undefined
        this.#prompt = { kind: 'search' }
        this.#input = new Input()
        this.#input.setValue(this.#query)
      } else if (matchesKey(data, 'escape')) {
        this.#receipts = []
        this.#query = ''
        this.#group = undefined
      } else if (matchesKey(data, 'down') || data === 'j')
        this.#selected = rows[Math.min(rows.length - 1, index + 1)]?.key
      else if (matchesKey(data, 'up') || data === 'k')
        this.#selected = rows[Math.max(0, index - 1)]?.key
      else if (line?.supervisor && matchesKey(data, 'enter')) {
        this.#group = line.supervisor
        this.#selected = undefined
      } else if (row && (matchesKey(data, 'enter') || data === 'o')) this.#act(row, 'open')
      else if (row && (data === 'a' || data === 'x')) {
        const kind = data === 'a' ? 'answer' : 'cancel'
        if (row.actions.includes(kind)) {
          if (kind === 'answer') this.#compose(row)
          else this.#prompt = { kind, row }
        } else if (kind === 'answer' && row.answerSecret) this.notice(SECRET_ANSWER)
        else this.notice('This source offers no ' + kind + ' action')
      }
    }
    this.actions.redraw()
  }

  dispose(): void {
    this.#answer?.dispose()
    this.#answer = undefined
  }

  invalidate(): void {
    this.#input.invalidate()
  }

  render(width: number): string[] {
    if (this.#sourceOffset !== undefined) return this.#renderSources(width)
    const issues = this.#sourceIssues()
    const first = issues[0]
    let sourceLines: string[] = []
    if (first) {
      const full =
        issues.length === 1 && !this.#prompt && width >= 60 && this.height() >= 12
          ? sourceFix(first).flatMap((line) => wrapTextWithAnsi(line, width))
          : []
      if (full.length && full.length <= Math.floor(this.height() / 2)) {
        sourceLines = [this.theme.warning('! source details · 1 unavailable'), ...full]
      } else {
        sourceLines = [
          this.theme.warning(
            `! source details · unavailable: ${issues.map((issue) => issue.name).join(', ')}`,
          ),
        ]
      }
    }
    const rows = this.#list()
    const selected = Math.max(
      0,
      rows.findIndex((line) => line.key === this.#selected),
    )
    const selectedLine = rows[selected]
    const row = selectedLine?.row
    if (this.#selected && !rows.some((item) => item.key === this.#selected))
      this.#selected = undefined
    const size = Math.max(
      1,
      this.height() -
        6 -
        Number(Boolean(row?.nativeSession)) -
        Number(this.#prompt?.kind === 'answer') -
        this.#notices().length -
        sourceLines.length,
    )
    // Keep the selected section's heading with its rows. Jumping to the first waiting turn
    // starts a fresh viewport even when the asks above it fill several screens.
    const sectionStart = selectedLine?.section
      ? rows.findIndex((item) => item.section === selectedLine.section)
      : 0
    const start = Math.max(
      sectionStart,
      selected - size + 1 + Number(Boolean(selectedLine?.section) && size > 1),
    )
    let asks = 0
    let turns = 0
    for (const item of this.#queue.rows) {
      const section = ownerSection(item)
      if (section === 'Asks you') asks++
      if (section === 'Your turn') turns++
    }
    const fit = (s: string) => truncateToWidth(s, Math.max(1, width), '…')
    const theme = this.theme
    const lines = [
      theme.brand('Agents') +
        '  ' +
        `Asks you ${asks} · Your turn ${turns}` +
        (turns && this.#ownerView() ? ' [t]' : '') +
        ` · ${this.#queue.rows.length} total` +
        (this.#query
          ? ' · /' + this.#query
          : this.#group
            ? ' · waits on ' + this.#group
            : this.#all
              ? ' · all'
              : ''),
    ]
    let previousSection: QueueLine['section']
    let remaining = size
    for (const [i, line] of rows.slice(start, start + size).entries()) {
      if (remaining <= 0) break
      if (line.section && line.section !== previousSection) {
        if (remaining === 1 && i > 0) break
        if (remaining > 1) {
          lines.push(theme.accent(line.section))
          remaining--
        }
        previousSection = line.section
      }
      remaining--
      const prefix = start + i === selected ? theme.accent('› ') : '  '
      const count = line.count === 1 ? '1 agent waits on it' : line.count + ' agents wait on it'
      const r = line.row
      if (!r) {
        lines.push(prefix + line.title + ' · ' + count)
        continue
      }
      const section = ownerSection(r)
      const answered = section === 'Asks you' && answeredSince(r)
      const state = answered
        ? theme.muted('you replied')
        : section === 'Asks you'
          ? theme.warning('needs you')
          : section === 'Your turn'
            ? theme.muted('your turn')
            : r.state === 'needs-you'
              ? theme.muted('waiting')
              : theme.muted(r.state)
      const wait = answered
        ? waitLabel(r.ownerRepliedAt ?? null) + ' ago'
        : r.state === 'needs-you' || section === 'Your turn'
          ? waitLabel(r.since)
          : ''
      lines.push(
        prefix +
          state +
          (wait ? ' ' + wait : '') +
          '  ' +
          r.title +
          (line.count ? ' · ' + count : '') +
          '  ' +
          theme.muted(
            r.place +
              (r.actions.includes('answer')
                ? ' · ' + answerCopy[r.answerEffect ?? 'unknown'].label
                : r.answerSecret
                  ? ' · Secret answer'
                  : ''),
          ),
      )
    }
    if (!rows.length)
      lines.push(
        this.#queue.loading.length
          ? 'Reading agents…'
          : this.#query
            ? 'No matching agents'
            : this.#group
              ? 'No agents waiting on this supervisor'
              : this.#queue.rows.length && !this.#all
                ? 'No agents waiting on you'
                : 'No agents reported',
      )
    if (row)
      lines.push(
        '',
        theme.muted(
          row.place +
            ' · ' +
            row.source +
            (row.reason ? ' · ' + row.reason : '') +
            (row.waitsOn?.kind === 'supervisor'
              ? ' · waits on ' + row.waitsOn.id
              : row.state === 'needs-you' && row.waitsOn === undefined
                ? ' · recipient unknown'
                : ''),
        ),
        row.summary || row.title,
        ...(row.answerSecret ? [theme.warning(SECRET_ANSWER)] : []),
        ...(row.ownerRepliedAt && (row.state === 'needs-you' || ownerSection(row) === 'Your turn')
          ? [
              answeredSince(row)
                ? theme.warning(
                    'You wrote ' + waitLabel(row.ownerRepliedAt) + ' ago, after this began',
                  )
                : theme.muted('You last wrote ' + waitLabel(row.ownerRepliedAt) + ' ago'),
            ]
          : []),
        ...(row.nativeSession
          ? [
              theme.muted(
                'Native session · ' + row.nativeSession.state + ' · ' + row.nativeSessionId,
              ),
            ]
          : []),
      )
    lines.push(...sourceLines)
    lines.push(...this.#notices())
    const prompt = this.#prompt
    if (prompt?.kind === 'cancel')
      lines.push(theme.warning('Cancel ' + prompt.row.title + '?  y / n'))
    else if (prompt) {
      lines.push(
        prompt.kind === 'search'
          ? 'Find agent'
          : answerCopy[prompt.row.answerEffect ?? 'unknown'].label + ' · ' + prompt.row.title,
      )
      if (prompt.kind === 'answer')
        lines.push(theme.muted(answerCopy[prompt.row.answerEffect ?? 'unknown'].hint))
      if (prompt.kind === 'answer')
        lines.push(theme.muted('Plain message only · use a reference for secrets'))
      const editor = prompt.kind === 'answer' ? this.#answer : this.#input
      if (editor) {
        editor.focused = this.focused
        lines.push(...editor.render(width))
      }
    } else {
      const keys = [
        ...(selectedLine?.supervisor ? ['↵ show waiting agents'] : []),
        ...(row?.actions.map(
          (a) =>
            ({
              open:
                row.nativeSession?.openSource === 'native-session'
                  ? '↵ open session'
                  : row.nativeSession?.openSource === 'fleet-lane'
                    ? '↵ open lane'
                    : '↵ open',
              answer: 'a ' + answerCopy[row.answerEffect ?? 'unknown'].label.toLowerCase(),
              cancel: 'x cancel',
            })[a],
        ) ?? []),
        '↑↓ select',
        '/ find',
      ]
      lines.push(
        theme.muted(keys.join(' · ')),
        theme.muted(
          (this.#all && !this.#query && !this.#group ? 'v owner waits' : 'v show all') +
            ' · r refresh · n conversation · q quit',
        ),
      )
    }
    // Preserve active prompts and command keys when the terminal shrinks.
    const height = Math.max(1, this.height())
    if (lines.length > height) lines.splice(1, lines.length - height)
    return lines.map(fit)
  }
}
