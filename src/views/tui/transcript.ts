import {
  type Component,
  Container,
  matchesKey,
  Spacer,
  Text,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { UNKNOWN_OUTCOME_STEP } from '../../domain/provider-values.js'
import type {
  BraidViewModel,
  ChildTaskView,
  MessageView,
  TranscriptPartView,
} from '../shared/models.js'
import { sanitizeDiff, sanitizeMarkdown, sanitizeTerminalText } from '../shared/sanitize.js'
import { displayPathText } from '../shared/display-paths.js'
import { FREE_QUOTA_SESSION_STEP, isFreeQuotaRefusal } from '../shared/free-quota.js'
import { toolCallDisplayLabel } from '../shared/tool-call-target.js'
import { SafeMarkdown } from './safe-markdown.js'
import type { BraidTheme } from './theme.js'

const COLLAPSIBLE_KINDS = new Set<TranscriptPartView['kind']>([
  'reasoning',
  'tool',
  'result',
  'artifact',
  'analysis',
])
export const STREAMING_TAIL_BYTES = 32 * 1024
const STREAMING_TAIL_PREFIX = '…\n'
const STREAMING_TAIL_CONTENT_BYTES =
  STREAMING_TAIL_BYTES - Buffer.byteLength(STREAMING_TAIL_PREFIX, 'utf8')
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export class TranscriptView extends Container {
  readonly #theme: BraidTheme
  #view: BraidViewModel | undefined
  #viewportRows = Number.MAX_SAFE_INTEGER
  #scrollTop = 0
  #followTail = true
  #pendingHistoryPosition: 'start' | { readonly tailOffsetRows: number } | undefined
  #lastLines: readonly string[] = []
  readonly #expandedParts = new Set<string>()
  /** What was drawn for each part view, and what it depended on besides the part itself. */
  readonly #drawnParts = new WeakMap<
    TranscriptPartView,
    { readonly key: string; readonly component: Component }
  >()
  #detailCursorId: string | undefined
  #detailPartsOf:
    | { readonly view: BraidViewModel; readonly parts: readonly TranscriptPartView[] }
    | undefined

  constructor(theme: BraidTheme) {
    super()
    this.#theme = theme
  }

  setView(view: BraidViewModel): void {
    this.#view = view
    this.clear()
    if (view.hiddenMessageCount > 0) {
      this.addChild(
        new Text(this.#theme.muted(`${view.hiddenMessageCount} earlier messages hidden`), 1, 0),
      )
    }
    for (const entry of view.queue ?? []) this.addChild(this.#queue(entry))
    for (const message of view.messages) this.addChild(this.#message(message))
    if (view.messages.length === 0) {
      this.addChild(new Spacer(1))
      this.addChild(
        new Text(
          this.#theme.muted(`Ask ${sanitizeTerminalText(view.profileName)} anything.`),
          1,
          0,
        ),
      )
    }
    const present = new Set(
      view.messages.flatMap((message) =>
        message.parts.filter((part) => COLLAPSIBLE_KINDS.has(part.kind)).map((part) => part.id),
      ),
    )
    for (const id of this.#expandedParts) if (!present.has(id)) this.#expandedParts.delete(id)
    if (this.#detailCursorId !== undefined && !present.has(this.#detailCursorId))
      this.#detailCursorId = undefined
  }

  /**
   * The shell invalidates itself on every frame and key press. The theme never changes here, and
   * each component sees a new text or width itself, so finished lines stay.
   */
  override invalidate(): void {}

  setViewportRows(rows: number): void {
    this.#viewportRows = Math.max(1, Math.floor(rows))
  }

  get followTail(): boolean {
    return this.#followTail
  }

  get canScroll(): boolean {
    return this.#maxScroll() > 0
  }

  navigationHint(): string {
    if (this.canScroll && !this.#followTail) return 'PgUp/PgDn history · End follow'
    if (this.#detailParts().length > 0) return 'Ctrl+E details'
    if (this.canScroll) return 'PgUp/PgDn history'
    return '/ commands · Ctrl+P'
  }

  hasCollapsibleDetails(): boolean {
    return this.#detailParts().length > 0
  }

  toggleDetails(): boolean {
    const view = this.#view
    if (view === undefined) return false
    const parts = this.#detailParts()
    if (parts.length === 0) return false
    const currentIndex = this.#detailCursorId
      ? parts.findIndex((part) => part.id === this.#detailCursorId)
      : -1
    const nextIndex = currentIndex < 0 ? parts.length - 1 : (currentIndex + 1) % parts.length
    const next = parts[nextIndex]
    if (next === undefined) return false
    this.#detailCursorId = next.id
    for (const id of this.#expandedParts) this.#expandedParts.delete(id)
    this.#expandedParts.add(next.id)
    this.setView(view)
    return true
  }

  /** Returns true when this key changed the transcript position. */
  handleInput(data: string): boolean {
    const page = Math.max(1, this.#viewportRows - 2)
    if (matchesKey(data, 'pageUp') || matchesKey(data, 'alt+pageUp')) {
      if (this.#followTail) {
        this.#openHistory({ tailOffsetRows: page })
        return true
      }
      this.#moveTo(this.#scrollTop - page)
      return true
    }
    if (matchesKey(data, 'pageDown') || matchesKey(data, 'alt+pageDown')) {
      this.#moveTo(this.#scrollTop + page)
      return true
    }
    if (matchesKey(data, 'home') || matchesKey(data, 'alt+home')) {
      if (this.#followTail) {
        this.#openHistory('start')
        return true
      }
      this.#moveTo(0)
      return true
    }
    if (matchesKey(data, 'end') || matchesKey(data, 'alt+end')) {
      this.#moveTo(this.#maxScroll())
      return true
    }
    return false
  }

  override render(width: number): string[] {
    const allLines = super.render(Math.max(1, Math.floor(width)))
    this.#lastLines = allLines
    if (this.#view?.messages.length === 0 && (this.#view.queue?.length ?? 0) === 0) {
      const prompt = allLines.at(-1) ?? ''
      const promptRow = Math.max(0, this.#viewportRows - 1)
      return [...Array.from({ length: Math.max(0, promptRow - 1) }, () => ''), prompt].slice(
        -this.#viewportRows,
      )
    }
    const max = Math.max(0, allLines.length - this.#viewportRows)
    if (this.#pendingHistoryPosition === 'start') {
      this.#scrollTop = 0
      this.#pendingHistoryPosition = undefined
    } else if (this.#pendingHistoryPosition !== undefined) {
      this.#scrollTop = Math.max(0, max - this.#pendingHistoryPosition.tailOffsetRows)
      this.#pendingHistoryPosition = undefined
    } else if (this.#followTail) this.#scrollTop = max
    else this.#scrollTop = Math.max(0, Math.min(this.#scrollTop, max))
    return allLines.slice(this.#scrollTop, this.#scrollTop + this.#viewportRows)
  }

  #moveTo(requested: number): void {
    const max = this.#maxScroll()
    this.#scrollTop = Math.max(0, Math.min(Math.trunc(requested), max))
    const followTail = this.#scrollTop >= max
    if (followTail && !this.#followTail) {
      this.#followTail = true
      if (this.#view !== undefined) this.setView(this.#view)
    } else {
      this.#followTail = followTail
    }
  }

  #openHistory(position: 'start' | { readonly tailOffsetRows: number }): void {
    this.#followTail = false
    this.#pendingHistoryPosition = position
    if (this.#view !== undefined) this.setView(this.#view)
  }

  #maxScroll(): number {
    return Math.max(0, this.#lastLines.length - this.#viewportRows)
  }

  #queue(entry: NonNullable<BraidViewModel['queue']>[number]): Text {
    const status =
      entry.status === 'blocked' ? this.#theme.danger('blocked') : this.#theme.warning('queued')
    const reason =
      entry.reason === undefined
        ? ''
        : `\n${this.#theme.muted(`↳ ${sanitizeTerminalText(entry.reason)}`)}`
    return new Text(
      `${status} ${entry.position}. ${sanitizeTerminalText(entry.text)}${reason}`,
      1,
      0,
    )
  }

  /** What the person typed, as every message of theirs is drawn. */
  #sentText(text: string): Text {
    const marker = this.#theme.highContrast ? '' : this.#theme.accent('› ')
    return new Text(`${marker}${sanitizeTerminalText(text)}`, 1, 0)
  }

  /** A message sent into an open run, set apart from the answer it interrupts and the next one. */
  #sentMessage(text: string): Container {
    const container = new Container()
    container.addChild(new Spacer(1))
    if (this.#theme.highContrast) container.addChild(new Text(this.#theme.accent('user:'), 1, 0))
    container.addChild(this.#sentText(text))
    container.addChild(new Spacer(1))
    return container
  }

  #message(message: MessageView): Container {
    const container = new Container()
    if (this.#theme.highContrast)
      container.addChild(new Text(this.#theme.accent(`${message.role}:`), 1, 0))
    if (message.role === 'user' && message.sentFindings !== undefined) {
      // The agent read a heading and quoted findings; the person sees what they did:
      // the finding they sent, as one indented quote, then what they typed.
      const marker = this.#theme.highContrast ? '' : this.#theme.accent('› ')
      const { findings, typed } = message.sentFindings
      container.addChild(
        new Text(
          `${marker}${this.#theme.muted(findings.length === 1 ? 'Review finding' : 'Review findings')}`,
          1,
          0,
        ),
      )
      for (const finding of findings)
        container.addChild(
          new HangingText(this.#theme.muted('│ '), sanitizeTerminalText(finding), 3, true),
        )
      container.addChild(new HangingText(marker, sanitizeTerminalText(typed), 1))
      return container
    }
    if (message.role === 'user') {
      container.addChild(this.#sentText(message.text))
      return container
    }

    container.addChild(new Spacer(1))
    if (message.continuedOn !== undefined)
      container.addChild(new Text(this.#theme.muted(`↳ ${message.continuedOn}`), 1, 0))
    const streamingTail = message.status === 'streaming' && this.#followTail
    const parts = message.parts
    const folded = foldedToolParts(parts)
    for (const [index, part] of parts.entries()) {
      const fold = folded.get(index)
      if (fold !== undefined && !fold.some((id) => this.#expandedParts.has(id))) {
        if (fold[0] === part.id) container.addChild(this.#foldedCards(fold.length))
        continue
      }
      container.addChild(this.#part(part, streamingTail))
    }
    if (message.parts.length === 0 && message.text) {
      container.addChild(this.#markdown(streamingTailText(message.text, streamingTail)))
    }
    for (const child of message.childTasks ?? []) container.addChild(this.#childTask(child))
    if (message.status === 'failed' || message.status === 'blocked') {
      container.addChild(
        new Text(this.#theme.danger(outcomeLine(message.status, message.outcome)), 1, 0),
      )
    } else if (message.status === 'expired' && message.outcome !== undefined) {
      container.addChild(
        new Text(this.#theme.warning(outcomeLine('expired', message.outcome)), 1, 0),
      )
    } else if (
      (message.status === 'incomplete' || message.status === 'unknown') &&
      message.outcome !== undefined
    ) {
      container.addChild(
        new Text(this.#theme.warning(outcomeLine('outcome unverified', message.outcome)), 1, 0),
      )
      container.addChild(new Text(this.#theme.warning(UNKNOWN_OUTCOME_STEP), 1, 0))
    } else if (message.status === 'cancelled' || message.status === 'aborted') {
      container.addChild(new Text(this.#theme.warning('cancelled'), 1, 0))
    } else if (message.status === 'redacted') {
      container.addChild(new Text(this.#theme.muted('content removed'), 1, 0))
    } else if (message.status === 'streaming') {
      container.addChild(new Text(this.#theme.warning(this.#theme.progress('working')), 1, 0))
    }
    // The refusal names OpenCode's subscription; the step names the paid route Braid already has.
    if (isFreeQuotaRefusal(message.outcome))
      container.addChild(new Text(this.#theme.warning(FREE_QUOTA_SESSION_STEP), 1, 0))
    for (const finding of message.reviewFindings ?? [])
      container.addChild(
        new HangingText(this.#theme.muted('↳ '), this.#theme.muted(reviewFindingLine(finding)), 1),
      )
    return container
  }

  /** A part that did not change keeps its component, and with it the lines already laid out. */
  #part(part: TranscriptPartView, streamingTail: boolean): Component {
    const key = JSON.stringify([
      streamingTail,
      this.#expandedParts.has(part.id),
      this.#detailCursorId === part.id,
      this.#view?.workspace,
    ])
    const drawn = this.#drawnParts.get(part)
    if (drawn?.key === key) return drawn.component
    const component = this.#drawPart(part, streamingTail)
    this.#drawnParts.set(part, { key, component })
    return component
  }

  #drawPart(part: TranscriptPartView, streamingTail: boolean): Component {
    const text = part.kind === 'text' ? streamingTailText(part.text, streamingTail) : part.text
    if (
      part.kind === 'text' &&
      part.input === undefined &&
      part.result === undefined &&
      part.error === undefined
    )
      return this.#markdown(text)
    if (COLLAPSIBLE_KINDS.has(part.kind)) return this.#card(part)
    if (part.sentByUser) return this.#sentMessage(part.text)
    const safeText = part.kind === 'artifact' ? sanitizeDiff(text) : sanitizeMarkdown(text)
    return this.#plainPart(part, safeText)
  }

  #plainPart(part: TranscriptPartView, text: string): Container {
    const container = new Container()
    const label = [part.kind === 'text' ? undefined : part.kind, part.status]
      .filter((word) => word !== undefined)
      .join(' · ')
    if (label) container.addChild(new Text(this.#theme.muted(label), 1, 0))
    if (text) container.addChild(this.#markdown(text))
    if (part.error)
      container.addChild(new Text(this.#theme.danger(this.#shownText(part.error)), 1, 0))
    return container
  }

  /** One child task under its turn: indented under its parent child, read only. */
  #childTask(child: ChildTaskView): Text {
    const plain = this.#theme.color === 'none'
    const [color, symbol] =
      child.status === 'failed'
        ? [this.#theme.danger, plain ? 'x' : '✗']
        : child.status === 'completed'
          ? [this.#theme.success, plain ? 'ok' : '✓']
          : child.status === 'cancelled'
            ? [this.#theme.muted, '·']
            : [this.#theme.warning, plain ? '>' : '●']
    // The symbol carries the outcome; only a failure or a cancellation adds a word.
    const word =
      child.status === 'failed' || child.status === 'cancelled' ? ` · ${child.status}` : ''
    const agent = child.runner === undefined ? '' : ` · ${child.runner}`
    const indent = '  '.repeat(Math.max(0, child.depth - 1))
    return new Text(
      `${indent}${this.#theme.muted('└ ')}${color(`${symbol} ${child.title}${agent}${word}`)}`,
      1,
      0,
    )
  }

  #card(part: TranscriptPartView): Container {
    const container = new Container()
    const status = part.status
    const label = cardLabel(part, this.#view?.workspace)
    const color =
      status === 'failed'
        ? this.#theme.danger
        : status === 'running' || status === 'queued'
          ? this.#theme.warning
          : status === 'complete'
            ? this.#theme.success
            : this.#theme.muted
    const plain = this.#theme.color === 'none'
    const symbol =
      status === 'failed'
        ? plain
          ? 'x'
          : '✗'
        : status === 'complete'
          ? plain
            ? 'ok'
            : '✓'
          : status === 'running'
            ? plain
              ? '>'
              : '●'
            : '·'
    // The symbol carries the outcome; only a failure, a cancellation or an unknown end adds a word.
    const word =
      status === 'failed' || status === 'cancelled' || status === 'unknown' ? ` · ${status}` : ''
    const expanded = part.collapsed === false || this.#expandedParts.has(part.id)
    const detail = expanded ? displayPathText(detailText(part), this.#view?.workspace) : ''
    const focus = this.#detailCursorId === part.id ? this.#theme.accent('◆ ') : ''
    container.addChild(
      new Text(`${focus}${color(`${symbol} ${sanitizeTerminalText(label)}${word}`)}`, 1, 0),
    )
    if (detail) {
      if (part.kind === 'reasoning') {
        container.addChild(
          new SafeMarkdown(
            sanitizeMarkdown(detail),
            2,
            0,
            this.#theme.markdown,
            { color: this.#theme.muted, italic: true },
            undefined,
            { allowHyperlinks: this.#theme.terminalMetadata },
          ),
        )
      } else {
        container.addChild(this.#markdown(detail, 2))
      }
    }
    if (part.error)
      container.addChild(new Text(this.#theme.danger(this.#shownText(part.error)), 2, 0))
    return container
  }

  /** Tool output with workspace paths relative and the home directory as `~`. */
  #shownText(value: string): string {
    return displayPathText(sanitizeTerminalText(value), this.#view?.workspace)
  }

  #foldedCards(count: number): Text {
    const symbol = this.#theme.color === 'none' ? 'ok' : '✓'
    return new Text(this.#theme.success(`${symbol} ${count} earlier tools`), 1, 0)
  }

  #markdown(text: string, paddingX = 1): SafeMarkdown {
    return new SafeMarkdown(
      sanitizeMarkdown(text),
      paddingX,
      0,
      this.#theme.markdown,
      undefined,
      undefined,
      { allowHyperlinks: this.#theme.terminalMetadata },
    )
  }

  /**
   * The parts Ctrl+E steps through, worked out once per view. Every card of a render reads them;
   * working them out per card formatted every card's detail once for each card on every event.
   */
  #detailParts(): readonly TranscriptPartView[] {
    const view = this.#view
    if (view === undefined) return []
    if (this.#detailPartsOf?.view !== view) {
      const parts = view.messages
        .flatMap((message) => message.parts)
        .filter((part) => COLLAPSIBLE_KINDS.has(part.kind) && hasPartDetail(part))
      this.#detailPartsOf = { view, parts }
    }
    return this.#detailPartsOf.parts
  }
}

/** Text after a prefix whose wrapped lines align under the text, not under the prefix. */
class HangingText implements Component {
  readonly #prefix: string
  readonly #text: string
  readonly #paddingX: number
  readonly #repeatPrefix: boolean

  /** `repeatPrefix` draws the prefix on every line, as a quote bar. */
  constructor(prefix: string, text: string, paddingX: number, repeatPrefix = false) {
    this.#prefix = prefix
    this.#text = text
    this.#paddingX = paddingX
    this.#repeatPrefix = repeatPrefix
  }

  invalidate(): void {}

  render(width: number): string[] {
    const indent = this.#paddingX + visibleWidth(this.#prefix)
    const pad = ' '.repeat(this.#paddingX)
    const hang = this.#repeatPrefix ? `${pad}${this.#prefix}` : ' '.repeat(indent)
    return this.#text
      .split('\n')
      .flatMap((paragraph) => wrapTextWithAnsi(paragraph, Math.max(1, width - indent - 1)))
      .map((line, index) => (index === 0 ? `${pad}${this.#prefix}${line}` : `${hang}${line}`))
  }
}

/** Finished tool cards beyond this many in a row fold into one line above the last three. */
const MAX_UNFOLDED_TOOL_RUN = 4
const TOOL_RUN_TAIL = 3

/** Maps each folded part's index to the ids of its fold, in order. */
function foldedToolParts(
  parts: readonly TranscriptPartView[],
): ReadonlyMap<number, readonly string[]> {
  const folded = new Map<number, readonly string[]>()
  let start = 0
  const close = (end: number) => {
    if (end - start <= MAX_UNFOLDED_TOOL_RUN) return
    const ids = parts.slice(start, end - TOOL_RUN_TAIL).map((part) => part.id)
    for (let index = start; index < end - TOOL_RUN_TAIL; index += 1) folded.set(index, ids)
  }
  for (const [index, part] of parts.entries()) {
    if (part.toolName !== undefined && part.status === 'complete') continue
    close(index)
    start = index + 1
  }
  close(parts.length)
  return folded
}

function cardLabel(part: TranscriptPartView, workspace: string | null | undefined): string {
  if (part.kind === 'reasoning') return 'thought'
  if (part.toolName !== undefined) return toolCallDisplayLabel(part.toolName, part.input, workspace)
  const subject = part.subject?.title
  if (subject && /(?:agent[-_ ]?)?turn[-_ ]result/iu.test(subject)) return 'run result'
  return subject ?? part.kind
}

const MAX_REVIEW_FINDING_CHARACTERS = 72

/** One muted line per sent finding; the review keeps the whole text and its citations. */
function reviewFindingLine(finding: string): string {
  const characters = Array.from(sanitizeTerminalText(finding).replace(/\s+/gu, ' ').trim())
  const shown =
    characters.length <= MAX_REVIEW_FINDING_CHARACTERS
      ? characters.join('')
      : `${characters.slice(0, MAX_REVIEW_FINDING_CHARACTERS - 1).join('')}…`
  return `Review finding: ${shown}`
}

/** The transcript names the cause; /activity keeps the whole record. */
const MAX_OUTCOME_CHARACTERS = 240

function outcomeLine(label: string, outcome: string | undefined): string {
  if (outcome === undefined) return label
  const characters = Array.from(sanitizeTerminalText(outcome))
  const shown =
    characters.length <= MAX_OUTCOME_CHARACTERS
      ? characters.join('')
      : `${characters.slice(0, MAX_OUTCOME_CHARACTERS - 1).join('')}…`
  return `${label}: ${shown}`
}

export function streamingTailText(text: string, streamingTail: boolean): string {
  if (!streamingTail) return text
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (totalBytes <= STREAMING_TAIL_BYTES) return text
  let consumedBytes = 0
  for (const entry of GRAPHEME_SEGMENTER.segment(text)) {
    if (totalBytes - consumedBytes <= STREAMING_TAIL_CONTENT_BYTES)
      return `${STREAMING_TAIL_PREFIX}${text.slice(entry.index)}`
    consumedBytes += Buffer.byteLength(entry.segment, 'utf8')
  }
  return STREAMING_TAIL_PREFIX
}

const partsWithDetail = new WeakMap<TranscriptPartView, boolean>()

/** Kept for each part view: the answer formats the whole detail, and every frame asks. */
function hasPartDetail(part: TranscriptPartView): boolean {
  const known = partsWithDetail.get(part)
  if (known !== undefined) return known
  const present = detailText(part).length > 0 || part.error !== undefined
  partsWithDetail.set(part, present)
  return present
}

function detailText(part: TranscriptPartView): string {
  if (
    part.kind === 'reasoning' ||
    part.kind === 'text' ||
    part.kind === 'warning' ||
    part.kind === 'error'
  )
    return part.text
  if (part.text) return part.text
  if (part.input !== undefined && part.result !== undefined) {
    return `input: ${formatValue(part.input)}\nresult: ${formatValue(part.result)}`
  }
  if (part.input !== undefined) return `input: ${formatValue(part.input)}`
  if (part.result !== undefined) return `result: ${formatValue(part.result)}`
  return ''
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return sanitizeTerminalText(value)
  try {
    return sanitizeTerminalText(JSON.stringify(value, null, 2) ?? String(value))
  } catch {
    return '[structured value unavailable]'
  }
}
