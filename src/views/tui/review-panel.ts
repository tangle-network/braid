import {
  Container,
  type Focusable,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import type {
  ActivityItemView,
  AnalysisReviewView,
  BraidViewModel,
  EntityDetailView,
} from '../shared/models.js'
import { sanitizeTerminalText } from '../shared/sanitize.js'
import { runnerDisplayName } from '../shared/runner-display-name.js'
import type { BraidTheme } from './theme.js'

export interface ReviewPanelOptions {
  readonly view: () => BraidViewModel
  readonly rows: () => number
  readonly onClose: () => void
  /** The analysis activity id; absent while a review is starting and not yet recorded. */
  readonly activityId?: string
  /** The command's own words, shown before the review is recorded. */
  readonly question?: string
  readonly command: 'ask' | 'analyze'
  readonly onSend: (item: ActivityItemView) => void
  readonly onStop: (item: ActivityItemView) => void
}

/**
 * The terminal's reading of a review: the question, then each finding with what it cites.
 * `i` swaps in the receipt (source, analyst, model use, timings, ids), which plain, headless
 * and export output print in full.
 */
export class ReviewPanel extends Container implements Focusable {
  readonly #theme: BraidTheme
  readonly #options: ReviewPanelOptions
  readonly #knownAnalyses: ReadonlySet<string>
  #activityId: string | undefined
  #receipt = false
  #scroll = 0
  #notice: string | undefined
  #focused = false

  constructor(theme: BraidTheme, options: ReviewPanelOptions) {
    super()
    this.#theme = theme
    this.#options = options
    this.#activityId = options.activityId
    this.#knownAnalyses = new Set(
      options
        .view()
        .activity.filter((item) => item.kind === 'analysis')
        .map((item) => item.id),
    )
  }

  get focused(): boolean {
    return this.#focused
  }

  set focused(value: boolean) {
    this.#focused = value
  }

  setNotice(notice: string | undefined): void {
    this.#notice = notice
    this.invalidate()
  }

  handleInput(data: string): void {
    const item = this.#item()
    if (matchesKey(data, 'escape') || matchesKey(data, 'left')) {
      this.#options.onClose()
      return
    }
    if (matchesKey(data, 'i')) {
      this.#receipt = !this.#receipt
      this.#scroll = 0
      this.invalidate()
      return
    }
    if (item !== undefined && running(item) && matchesKey(data, 'x')) {
      this.#options.onStop(item)
      return
    }
    if (item !== undefined && !running(item) && matchesKey(data, 'p')) {
      this.#options.onSend(item)
      return
    }
    const page = Math.max(1, this.#bodyRows() - 1)
    if (matchesKey(data, 'up')) this.#scrollBy(-1)
    else if (matchesKey(data, 'down')) this.#scrollBy(1)
    else if (matchesKey(data, 'pageUp')) this.#scrollBy(-page)
    else if (matchesKey(data, 'pageDown')) this.#scrollBy(page)
    else if (matchesKey(data, 'home')) this.#scrollBy(-Number.MAX_SAFE_INTEGER)
    else if (matchesKey(data, 'end')) this.#scrollBy(Number.MAX_SAFE_INTEGER)
  }

  override render(width: number): string[] {
    const safeWidth = Math.max(1, width)
    const item = this.#item()
    const review = item?.analysisReview
    const bodyRows = this.#bodyRows()
    const lines = this.#receipt
      ? this.#receiptLines(item, safeWidth)
      : this.#summaryLines(item, review, safeWidth)
    const maxScroll = Math.max(0, lines.length - bodyRows)
    this.#scroll = Math.max(0, Math.min(this.#scroll, maxScroll))
    const visible = lines.slice(this.#scroll, this.#scroll + bodyRows)
    const divider = this.#theme.muted('─'.repeat(safeWidth))
    return [
      this.#line(this.#header(review), safeWidth),
      divider,
      ...visible,
      ...Array.from({ length: bodyRows - visible.length }, () => ''),
      divider,
      this.#line(this.#theme.muted(this.#footer(item, review, maxScroll > 0)), safeWidth),
    ]
  }

  /** The bound analysis, or the one this panel's command started once it is recorded. */
  #item(): ActivityItemView | undefined {
    const activity = this.#options.view().activity
    if (this.#activityId === undefined) {
      const started = activity.find(
        (item) => item.kind === 'analysis' && !this.#knownAnalyses.has(item.id),
      )
      if (started !== undefined) this.#activityId = started.id
    }
    return this.#activityId === undefined
      ? undefined
      : activity.find((item) => item.id === this.#activityId)
  }

  #header(review: AnalysisReviewView | undefined): string {
    const heading =
      review?.question ??
      (review?.recipe === undefined ? undefined : recipeWords(review.recipe)) ??
      this.#options.question ??
      (this.#options.command === 'ask' ? 'question' : 'analysis')
    return `${this.#theme.brand('Review')}${this.#theme.muted(' · ')}${this.#theme.text(
      sanitizeTerminalText(heading),
    )}`
  }

  #summaryLines(
    item: ActivityItemView | undefined,
    review: AnalysisReviewView | undefined,
    width: number,
  ): string[] {
    const view = this.#options.view()
    const runner = review?.runner ?? view.runner
    const model = review?.model ?? view.model
    const agent = sanitizeTerminalText(runnerDisplayName(runner))
    const route = `${agent} · ${sanitizeTerminalText(model)}`
    const lines: string[] = []
    if (this.#notice !== undefined)
      lines.push(...this.#wrap(this.#theme.success(this.#notice), width))
    if (item === undefined || running(item)) {
      lines.push(
        ...this.#wrap(this.#theme.warning(this.#theme.progress('reviewing')), width, ` · ${route}`),
      )
      return lines
    }
    if (item.status === 'failed' || item.status === 'cancelled') {
      const cause =
        review?.error ?? (item.status === 'cancelled' ? 'stopped' : 'the analyst did not finish')
      lines.push(...this.#wrap(this.#theme.danger(`review ${item.status} · ${cause}`), width))
      return lines
    }
    const findings = review?.findings ?? []
    const cited = findings.filter((finding) => finding.supported).length
    const count =
      findings.length === 0
        ? 'no findings'
        : `${findings.length} finding${findings.length === 1 ? '' : 's'}, ${
            cited === findings.length ? 'all quoted' : `${cited} quoted`
          }`
    lines.push(...this.#wrap(this.#theme.muted(`${route} · ${count}`), width))
    if (review?.sourceIncomplete !== undefined)
      lines.push(
        ...this.#wrap(
          this.#theme.warning(`! source incomplete: ${review.sourceIncomplete}`),
          width,
        ),
      )
    if (review?.citationCheckFailed === true)
      lines.push(...this.#wrap(this.#theme.warning('! citation check failed'), width))
    for (const [index, finding] of findings.entries()) {
      const marks = [
        ...(finding.severity === undefined ? [] : [finding.severity]),
        ...(finding.supported ? [] : ['not quoted']),
      ]
      const number = `${index + 1}. `
      const body = `${this.#theme.text(finding.title)}${
        marks.length === 0 ? '' : this.#theme.warning(` · ${marks.join(' · ')}`)
      }${finding.sent ? this.#theme.success(' · sent') : ''}`
      lines.push(...this.#hanging(this.#theme.accent(number), body, width, number.length))
      if (finding.citation !== undefined)
        lines.push(
          ...this.#hanging(
            `${' '.repeat(number.length)}${this.#theme.muted('↳ ')}`,
            this.#theme.muted(finding.citation),
            width,
            number.length + 2,
          ),
        )
    }
    return lines
  }

  #receiptLines(item: ActivityItemView | undefined, width: number): string[] {
    const detail = this.#detail(item)
    if (detail === undefined)
      return this.#wrap(this.#theme.muted('No receipt has been recorded yet.'), width)
    return detail.lines.flatMap((value) => {
      const safe = sanitizeTerminalText(value)
      const styled = safe.startsWith('── ')
        ? this.#theme.accent(safe)
        : safe.startsWith('! ')
          ? this.#theme.warning(safe)
          : safe.startsWith('↳ ')
            ? this.#theme.muted(safe)
            : safe
      return this.#wrap(styled, width)
    })
  }

  #detail(item: ActivityItemView | undefined): EntityDetailView | undefined {
    if (item?.entityId === undefined) return undefined
    return this.#options
      .view()
      .entityDetails?.find(
        (detail) => detail.entityType === 'analysis' && detail.entityId === item.entityId,
      )
  }

  #footer(
    item: ActivityItemView | undefined,
    review: AnalysisReviewView | undefined,
    scrolls: boolean,
  ): string {
    if (item === undefined || running(item))
      return item === undefined ? 'esc close' : 'x stop review · esc close'
    const keys = [
      ...(scrolls ? ['↑↓ scroll'] : []),
      ...((review?.findings ?? []).some((finding) => finding.supported) && !this.#receipt
        ? ['p send to chat']
        : []),
      this.#receipt ? 'i summary' : 'i receipt',
      'esc close',
    ]
    return keys.join(' · ')
  }

  #scrollBy(delta: number): void {
    const next = Math.max(0, this.#scroll + delta)
    if (next === this.#scroll) return
    this.#scroll = next
    this.invalidate()
  }

  #bodyRows(): number {
    return Math.max(1, this.#options.rows() - 4)
  }

  #wrap(value: string, width: number, suffix = ''): string[] {
    return wrapTextWithAnsi(`${value}${this.#theme.muted(suffix)}`, Math.max(1, width - 1)).map(
      (line) => this.#line(line, width),
    )
  }

  /** Wraps a numbered line so continuation rows align under its text. */
  /** `prefix` is `indent` columns wide; the body wraps once beside it and every row keeps that indent. */
  #hanging(prefix: string, body: string, width: number, indent: number): string[] {
    const bodyWidth = Math.max(1, width - 1 - indent)
    const hang = ' '.repeat(indent)
    return wrapTextWithAnsi(body, bodyWidth).map((line, index) =>
      this.#line(`${index === 0 ? prefix : hang}${line}`, width),
    )
  }

  #line(value: string, width: number): string {
    return truncateToWidth(` ${value}`, Math.max(1, width), '…', true)
  }
}

function running(item: ActivityItemView): boolean {
  return item.status === 'running' || item.status === 'starting' || item.status === 'waiting'
}

/** "failure-analysis" reads as "failure analysis". */
function recipeWords(recipe: string): string {
  return recipe.replace(/[-_]+/gu, ' ').trim()
}
