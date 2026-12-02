import {
  type Component,
  type Focusable,
  matchesKey,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { sanitizeTerminalText } from '../shared/sanitize.js'
import { focusedSurfaceLines } from './focused-surface.js'
import type { BraidTheme } from './theme.js'

export interface FindingPickerItem {
  readonly id: string
  readonly text: string
  /** What the finding cites, such as "Edit src/slugify.js". */
  readonly citation?: string
  readonly sent: boolean
}

export interface FindingPickerOptions {
  readonly findings: readonly FindingPickerItem[]
  readonly rows: () => number
  readonly onSelect: (finding: FindingPickerItem) => void
  readonly onCancel: () => void
}

/**
 * Chooses one review finding to send into the conversation. It covers the whole terminal, as the
 * review does, so no review text shows around it, and each finding wraps in full with its
 * citation on the line below, as the review prints them.
 */
export class FindingPicker implements Component, Focusable {
  readonly #theme: BraidTheme
  readonly #options: FindingPickerOptions
  #selected = 0
  #focused = false

  constructor(theme: BraidTheme, options: FindingPickerOptions) {
    this.#theme = theme
    this.#options = options
    const firstUnsent = options.findings.findIndex((finding) => !finding.sent)
    this.#selected = Math.max(0, firstUnsent)
  }

  get focused(): boolean {
    return this.#focused
  }

  set focused(value: boolean) {
    this.#focused = value
  }

  invalidate(): void {}

  handleInput(data: string): void {
    const count = this.#options.findings.length
    if (matchesKey(data, 'escape') || matchesKey(data, 'left') || matchesKey(data, 'ctrl+c')) {
      this.#options.onCancel()
      return
    }
    if (matchesKey(data, 'up')) this.#selected = Math.max(0, this.#selected - 1)
    else if (matchesKey(data, 'down')) this.#selected = Math.min(count - 1, this.#selected + 1)
    else if (/^[1-9]$/u.test(data) && Number(data) <= count) {
      this.#selected = Number(data) - 1
      const finding = this.#options.findings[this.#selected]
      if (finding !== undefined) this.#options.onSelect(finding)
    } else if (matchesKey(data, 'enter')) {
      const finding = this.#options.findings[this.#selected]
      if (finding !== undefined) this.#options.onSelect(finding)
    }
  }

  render(width: number): string[] {
    const rows = Math.max(4, Math.floor(this.#options.rows()))
    const bodyRows = rows - 4
    const blocks = this.#options.findings.map((finding, index) =>
      this.#block(finding, index, width),
    )
    const body: string[] = []
    let selectedStart = 0
    let selectedEnd = 0
    for (const [index, block] of blocks.entries()) {
      if (index > 0) body.push('')
      if (index === this.#selected) selectedStart = body.length
      body.push(...block)
      if (index === this.#selected) selectedEnd = body.length
    }
    // Keep the selected finding in view when the findings outgrow the screen.
    const offset =
      body.length <= bodyRows
        ? 0
        : Math.max(0, Math.min(selectedStart, selectedEnd - bodyRows, body.length - bodyRows))
    return focusedSurfaceLines({
      theme: this.#theme,
      title: 'Send a finding to this conversation',
      body: body.slice(offset, offset + bodyRows),
      footer: '↑↓ choose · enter send · esc cancel',
      width,
      rows,
    })
  }

  #block(finding: FindingPickerItem, index: number, width: number): string[] {
    const selected = index === this.#selected
    const marker = selected ? this.#theme.accent('→ ') : '  '
    const number = `${index + 1}. `
    // One space of padding, the two-column marker, then the number.
    const indent = 3 + number.length
    const hang = ' '.repeat(indent)
    const text = sanitizeTerminalText(finding.text).replace(/\s+/gu, ' ').trim()
    const styled = selected ? this.#theme.brand(text) : this.#theme.text(text)
    const sent = finding.sent ? this.#theme.success(' · sent') : ''
    const bodyWidth = Math.max(1, width - indent - 1)
    const lines = wrapTextWithAnsi(`${styled}${sent}`, bodyWidth).map((line, row) =>
      row === 0 ? ` ${marker}${this.#theme.accent(number)}${line}` : `${hang}${line}`,
    )
    if (finding.citation !== undefined) {
      const citation = sanitizeTerminalText(finding.citation)
      lines.push(
        ...wrapTextWithAnsi(this.#theme.muted(`↳ ${citation}`), bodyWidth).map(
          (line) => `${hang}${line}`,
        ),
      )
    }
    return lines
  }
}
