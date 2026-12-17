import { Input } from '@earendil-works/pi-tui/dist/components/input.js'
import { matchesKey } from '@earendil-works/pi-tui/dist/keys.js'
import { truncateToWidth } from '@earendil-works/pi-tui/dist/utils.js'
import type {
  AgentAction,
  AgentIntent,
  AgentQueue,
  AgentRow,
} from '../../domain/agent-attention.js'
import { redactSensitiveText } from '../../domain/secret-sanitizer.js'
import { oneLine } from '../../domain/text.js'
import type { BraidTheme } from './theme.js'

interface QueueActions {
  readonly dispatch: (intent: AgentIntent) => void
  readonly operationId: () => string
  readonly redraw: () => void
  readonly refresh: () => void
  readonly quit: () => void
  readonly conversation: () => void
}

type Prompt = { kind: 'answer' | 'cancel'; row: AgentRow } | { kind: 'search' }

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

export class AgentQueueScreen {
  #queue: AgentQueue = { rows: [], loading: [], unavailable: [] }
  #selected: string | undefined
  #query = ''
  #prompt: Prompt | undefined
  #input = new Input()
  #notice = ''
  #busy = false
  focused = false
  constructor(
    readonly theme: BraidTheme,
    readonly height: () => number,
    readonly actions: QueueActions,
  ) {}

  setQueue(queue: AgentQueue): void {
    this.#queue = queue
    this.actions.redraw()
  }

  notice(message: string): void {
    this.#busy = false
    this.receipt(message)
  }

  receipt(message: string): void {
    this.#notice = oneLine(redactSensitiveText(message), 200) ?? ''
    this.actions.redraw()
  }

  #list(): readonly AgentRow[] {
    const query = this.#query.trim().toLowerCase()
    return query
      ? this.#queue.rows.filter((row) =>
          [row.title, row.place, row.state, row.source, row.reason].some((field) =>
            field.toLowerCase().includes(query),
          ),
        )
      : this.#queue.rows
  }

  #act(row: AgentRow, kind: AgentAction, text = ''): void {
    if (!row.actions.includes(kind)) {
      this.notice('This source offers no ' + kind + ' action')
      return
    }
    this.#selected = row.id
    const operationId = this.actions.operationId()
    this.#busy = true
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
    if (this.#prompt) {
      const prompt = this.#prompt
      if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
        this.#prompt = undefined
      } else if (prompt.kind === 'cancel') {
        if (data === 'y') {
          this.#prompt = undefined
          this.#act(prompt.row, 'cancel')
        }
        if (data === 'n') this.#prompt = undefined
      } else if (matchesKey(data, 'enter')) {
        const value = this.#input.getValue().trim()
        if (prompt.kind === 'search') this.#query = value
        else if (value) this.#act(prompt.row, 'answer', value)
        this.#prompt = undefined
      } else {
        this.#input.handleInput(data)
        if (prompt.kind === 'search') this.#query = this.#input.getValue()
      }
    } else {
      const rows = this.#list()
      const index = Math.max(
        0,
        rows.findIndex((row) => row.id === this.#selected),
      )
      const row = rows[index]
      if (data === 'q' || matchesKey(data, 'ctrl+c')) this.actions.quit()
      else if (data === 'r') this.actions.refresh()
      else if (data === 'n') {
        this.#busy = true
        this.actions.conversation()
      } else if (data === '/') {
        this.#prompt = { kind: 'search' }
        this.#input = new Input()
        this.#input.setValue(this.#query)
      } else if (matchesKey(data, 'escape')) this.#query = ''
      else if (matchesKey(data, 'down') || data === 'j')
        this.#selected = rows[Math.min(rows.length - 1, index + 1)]?.id
      else if (matchesKey(data, 'up') || data === 'k')
        this.#selected = rows[Math.max(0, index - 1)]?.id
      else if (row && (matchesKey(data, 'enter') || data === 'o')) this.#act(row, 'open')
      else if (row && (data === 'a' || data === 'x')) {
        const kind = data === 'a' ? 'answer' : 'cancel'
        if (row.actions.includes(kind)) {
          this.#prompt = { kind, row }
          this.#input = new Input()
        } else this.notice('This source offers no ' + kind + ' action')
      }
    }
    this.actions.redraw()
  }

  invalidate(): void {
    this.#input.invalidate()
  }

  render(width: number): string[] {
    const rows = this.#list()
    const selected = Math.max(
      0,
      rows.findIndex((row) => row.id === this.#selected),
    )
    const row = rows[selected]
    if (this.#selected && !rows.some((item) => item.id === this.#selected))
      this.#selected = undefined
    const size = Math.max(
      1,
      this.height() -
        6 -
        Number(this.#prompt?.kind === 'answer') -
        Number(Boolean(this.#notice)) -
        Number(Boolean(this.#queue.unavailable.length)),
    )
    const start = Math.max(0, selected - size + 1)
    const needs = this.#queue.rows.filter((r) => r.state === 'needs-you').length
    const fit = (s: string) => truncateToWidth(s, Math.max(1, width), '…')
    const theme = this.theme
    const lines = [
      theme.brand('Agents') +
        '  ' +
        this.#queue.rows.length +
        ' total · ' +
        needs +
        ' need you' +
        (this.#query ? ' · /' + this.#query : ''),
    ]
    for (const [i, r] of rows.slice(start, start + size).entries()) {
      const state = r.state === 'needs-you' ? theme.warning('needs you') : theme.muted(r.state)
      const wait = r.state === 'needs-you' ? waitLabel(r.since) : ''
      lines.push(
        (start + i === selected ? theme.accent('› ') : '  ') +
          state +
          (wait ? ' ' + wait : '') +
          '  ' +
          r.title +
          '  ' +
          theme.muted(
            r.place +
              (r.actions.includes('answer')
                ? ' · ' + answerCopy[r.answerEffect ?? 'unknown'].label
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
            : 'No agents reported',
      )
    if (row)
      lines.push(
        '',
        theme.muted(row.place + ' · ' + row.source + (row.reason ? ' · ' + row.reason : '')),
        row.summary || row.title,
      )
    if (this.#queue.unavailable.length)
      lines.push(theme.warning('Unavailable · ' + this.#queue.unavailable.join(', ')))
    if (this.#notice) lines.push(this.#notice)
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
      this.#input.focused = this.focused
      lines.push(...this.#input.render(width))
    } else {
      const keys = [
        ...(row?.actions.map(
          (a) =>
            ({
              open: '↵ open',
              answer: 'a ' + answerCopy[row.answerEffect ?? 'unknown'].label.toLowerCase(),
              cancel: 'x cancel',
            })[a],
        ) ?? []),
        '↑↓ select',
        '/ find',
      ]
      lines.push(theme.muted(keys.join(' · ')), theme.muted('r refresh · n conversation · q quit'))
    }
    // Preserve active prompts and command keys when the terminal shrinks.
    const height = Math.max(1, this.height())
    if (lines.length > height) lines.splice(1, lines.length - height)
    return lines.map(fit)
  }
}
