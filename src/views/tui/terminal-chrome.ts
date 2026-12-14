import { type Component, sliceByColumn, visibleWidth } from '@earendil-works/pi-tui'
import { attentionLabel } from '../shared/attention-projection.js'
import type { BraidViewModel, WorkStripItemView } from '../shared/models.js'
import { runnerDisplayName } from '../shared/runner-display-name.js'
import { sanitizeNotification } from '../shared/sanitize.js'
import type { ComposerMode } from './composer-view.js'
import { executionTargetFor } from './execution-target.js'
import {
  fitTerminalAtomic,
  fitTerminalColumns,
  renderTerminalContext,
  terminalContextModeForColumns,
  terminalValuePart,
} from './terminal-identity.js'
import type { BraidTheme } from './theme.js'

export interface TerminalChromeState {
  readonly view: BraidViewModel
  readonly quitArmed: boolean
  readonly activityVisible: boolean
  readonly navigationHint: string
  readonly composerMode: ComposerMode
  /** An interaction held back so it cannot take an unsent draft, such as `permission waiting · alt+p`. */
  readonly deferredInteraction?: string
}

/** Fixed-height terminal chrome; the transcript never owns these lines. */
export class TerminalChrome implements Component {
  #theme: BraidTheme
  #state: TerminalChromeState | undefined

  constructor(theme: BraidTheme) {
    this.#theme = theme
  }

  setState(state: TerminalChromeState): void {
    this.#state = state
  }

  invalidate(): void {}

  render(width: number): string[] {
    return [...this.renderTop(width), ...this.renderBottom(width)]
  }

  renderTop(_width: number): string[] {
    return []
  }

  renderBottom(width: number): string[] {
    const state = this.#state
    if (!state) return []
    const safeWidth = Math.max(1, Math.floor(width))
    const { view } = state
    const mode = terminalContextModeForColumns(safeWidth)
    const target = executionTargetFor(view)
    const deferred = state.quitArmed ? undefined : state.deferredInteraction
    const transientNotice = state.quitArmed ? undefined : (deferred ?? transientNoticeFor(view))
    const workStrip = renderWorkStrip(this.#theme, view, mode, safeWidth)
    const noticeText = (value: string) =>
      value === deferred
        ? this.#theme.warning(sanitizeNotification(value))
        : statusText(this.#theme, view, value)
    const statusValue = transientNotice ?? conciseStatus(view, state.quitArmed)
    const status = noticeText(statusValue)
    const navigation =
      mode === 'narrow' || transientNotice !== undefined
        ? ''
        : navigationHint(view, state.navigationHint, state.composerMode, mode)
    const hint = terminalValuePart(this.#theme, navigation)
    const identity = {
      workspace: view.workspace,
      conversationTitle: view.conversationTitle,
      branch: view.branchLabel ?? view.branch,
      profileName: target.profileName,
      runner: target.runner,
      model: target.model,
      ...(target.backend === undefined ? {} : { backend: target.backend }),
      connection: target.connection,
      ...(target.effort === undefined ? {} : { effort: target.effort }),
    } as const
    const noticeRow =
      transientNotice === undefined ? undefined : fitTerminalAtomic(status, safeWidth)
    const idleHint = navigation.startsWith('/ commands') ? [] : [hint]
    // What the conversation has cost stays in view. An estimate always says so, and says who
    // is not billed for it when the row has room; the hint gives way to both.
    const cost = mode === 'narrow' ? [] : costParts(this.#theme, view)
    const right = state.quitArmed
      ? [status]
      : mode === 'standard' && view.activeRunId !== undefined
        ? navigation === 'input unavailable'
          ? [status, ...cost, hint]
          : [status, ...cost]
        : view.activeRunId !== undefined || status.length > 0
          ? [status, ...cost, hint]
          : [...cost, ...idleHint]
    // A notice takes the status; the count of conversations that wait elsewhere stays in view.
    const elsewhere = state.quitArmed ? '' : waitingElsewhere(view)
    const besideNotice = elsewhere === '' ? [] : [this.#theme.warning(elsewhere)]
    const identityRow = renderTerminalContext(
      this.#theme,
      identity,
      noticeRow === undefined ? right : besideNotice,
      safeWidth,
      mode === 'narrow' || state.quitArmed ? 'right' : 'left',
    )
    const identityRows = noticeRow === undefined ? [identityRow] : [identityRow, noticeRow]
    return boundedTerminalRows([...identityRows, ...workStrip], safeWidth)
  }
}

const WAITING_FOR_YOU = attentionLabel({ state: 'waiting' })

function costParts(theme: BraidTheme, view: BraidViewModel): readonly string[] {
  const cost = view.sessionUsage.cost
  if (cost === undefined) return []
  return [
    terminalValuePart(theme, cost.label),
    ...(cost.shortNote === undefined ? [] : [terminalValuePart(theme, cost.shortNote)]),
  ]
}

function renderWorkStrip(
  theme: BraidTheme,
  view: BraidViewModel,
  mode: ReturnType<typeof terminalContextModeForColumns>,
  width: number,
): readonly string[] {
  const items = view.workStrip
  if (items === undefined || items.length < 2) return []
  if (mode === 'narrow') {
    const waiting = items.filter((item) => item.state === 'waiting').length
    const needed = waiting === 0 ? '' : ` · ${theme.warning(`${waiting} ${WAITING_FOR_YOU}`)}`
    return [
      fitTerminalAtomic(
        `${theme.muted(`work ${items.length}`)}${needed}${theme.muted(' · /activity to switch')}`,
        width,
      ),
    ]
  }
  const limit = mode === 'wide' ? Math.min(items.length, 8) : Math.min(items.length, 3)
  const rows = items.slice(0, limit).map((item) => workStripItem(theme, item, mode, width))
  if (items.length > limit) {
    rows.push(theme.muted(`work +${items.length - limit} more · /activity to browse`))
  }
  return rows
}

function workStripItem(
  theme: BraidTheme,
  item: WorkStripItemView,
  mode: Exclude<ReturnType<typeof terminalContextModeForColumns>, 'narrow'>,
  width: number,
): string {
  const marker = item.focused ? theme.accent('focus') : theme.muted('work')
  const state = sanitizeNotification(item.state)
  const runner = runnerDisplayName(sanitizeNotification(item.runner ?? '?'))
  const model =
    sanitizeNotification(item.model ?? '?')
      .split('/')
      .at(-1) ?? '?'
  const branchWidth = Math.max(12, Math.min(mode === 'wide' ? 44 : 28, Math.floor(width / 3)))
  const branch = compactWorkIdentity(item.label, branchWidth)
  const actionEntries = Object.entries(item.actions)
  const actions = (
    mode === 'wide'
      ? actionEntries.map(([name, available]) => `${available ? '' : '!'}${name}`)
      : actionEntries.flatMap(([name, available]) => (available ? [name] : []))
  ).join('/')
  const waiting =
    item.interactionCount === 0
      ? ''
      : theme.warning(
          `${item.interactionCount} waiting interaction${item.interactionCount === 1 ? '' : 's'}`,
        )
  const actionText = actions.length === 0 ? '' : theme.muted(`actions ${actions}`)
  const stateText = item.state === 'waiting' ? theme.warning(WAITING_FOR_YOU) : theme.muted(state)
  const left = [`${marker} ${branch}`, stateText, theme.muted(`${runner} · ${model}`)]
  const full = fitTerminalColumns(left, [waiting, actionText], width, 'left')
  if (item.focused && actionText.length > 0 && !full.includes('actions ')) {
    return fitTerminalColumns(left, [actionText], width, 'left')
  }
  return full
}

function compactWorkIdentity(value: string, maxWidth: number): string {
  const safe = sanitizeNotification(value)
  const width = visibleWidth(safe)
  if (width <= maxWidth) return safe
  const contentWidth = Math.max(2, maxWidth - 1)
  const prefixWidth = Math.ceil(contentWidth * 0.65)
  const suffixWidth = contentWidth - prefixWidth
  const prefix = sliceByColumn(safe, 0, prefixWidth, true)
  const suffix = sliceByColumn(safe, Math.max(0, width - suffixWidth), suffixWidth, true)
  return `${prefix}…${suffix}`
}

function boundedTerminalRows(rows: readonly string[], width: number): string[] {
  return rows.map((row) => fitTerminalAtomic(row, width))
}

function statusText(theme: BraidTheme, view: BraidViewModel, value: string): string {
  const safe = sanitizeNotification(value)
  if (value === 'outcome unverified' || value.includes(WAITING_FOR_YOU)) return theme.warning(safe)
  if (view.status === 'failed' || view.status === 'storage-failure') return theme.danger(safe)
  if (view.status === 'running' || view.status === 'waiting' || view.status === 'cancelling')
    return theme.warning(safe)
  if (view.status === 'cancelled' || view.status === 'expired') return theme.warning(safe)
  return theme.success(safe)
}

function conciseStatus(view: BraidViewModel, quitArmed: boolean): string {
  if (quitArmed) return 'Ctrl+C again to quit'
  if (terminalOutcomeIsUnknown(view)) return 'outcome unverified'
  // Runs that wait in other conversations are named beside whatever this one is doing.
  return [conversationStatus(view), waitingElsewhere(view)]
    .filter((part) => part !== '')
    .join(' · ')
}

/** How many other conversations hold a run that waits for the user. */
function waitingElsewhere(view: BraidViewModel): string {
  const conversations = new Set(
    (view.attention?.runs ?? [])
      .filter((run) => run.state === 'waiting' && run.conversationId !== view.conversationId)
      .map((run) => run.conversationId),
  )
  return conversations.size === 0 ? '' : `${conversations.size} ${WAITING_FOR_YOU}`
}

function conversationStatus(view: BraidViewModel): string {
  const status = view.status
  if (status === 'starting') return 'starting · Ctrl+C stop'
  if (status === 'streaming' || status === 'running') return 'working · Ctrl+C stop'
  if (status === 'waiting' || status === 'detached') {
    // A runner at its own prompt is answered in its terminal, not in Braid's composer.
    const own = view.conversations.find((conversation) => conversation.active)?.attention
    if (own?.terminal === true && own.state === 'waiting') return `${WAITING_FOR_YOU} · /attach`
    return status === 'waiting' ? 'waiting for input' : 'running remotely'
  }
  if (status === 'reconnecting') return 'reconnecting'
  if (status === 'cancelling') return 'stopping'
  if (status === 'completed' || status === 'ready' || status === 'empty') return ''
  if (status === 'cancelled') return 'cancelled'
  if (status === 'failed') return 'failed'
  if (status === 'expired') return 'expired'
  if (status === 'unknown') return 'status unavailable'
  if (status === 'storage-failure') return 'storage error'
  const notification = sanitizeNotification(view.notice ?? view.statusText)
  return notification === 'ready for a message' ? '' : notification
}

function navigationHint(
  view: BraidViewModel,
  fallback: string,
  composerMode: ComposerMode,
  mode: ReturnType<typeof terminalContextModeForColumns>,
): string {
  if (view.activeRunId !== undefined) {
    const queue = view.capabilities['run.queue']?.available === true
    const steer = view.capabilities['run.steer']?.available === true
    if (queue && steer)
      return composerMode === 'steer' ? 'Enter steers · Alt+S queue' : 'Enter queues · Alt+S steer'
    if (queue) return 'Enter queues'
    if (steer) return 'Enter steers'
    return 'input unavailable'
  }
  if (terminalOutcomeIsUnknown(view)) return '/activity inspect'
  if (view.status === 'failed' || view.status === 'unknown') {
    return '/activity details · /new'
  }
  return mode === 'standard' ? compactNavigationHint(fallback) : fallback
}

function compactNavigationHint(value: string): string {
  return value.includes('/ commands') ? '/ commands' : value
}

function terminalOutcomeIsUnknown(view: BraidViewModel): boolean {
  if (view.activeRunId !== undefined) return false
  // The open conversation's own last run: a run still going in another conversation is not an
  // outcome this one failed to verify.
  const completeness = view.runs.findLast(
    (run) => run.conversationId === undefined || run.conversationId === view.conversationId,
  )?.completeness
  return (
    completeness === 'incomplete' ||
    completeness === 'missing-history' ||
    completeness === 'unknown'
  )
}

function transientNoticeFor(view: BraidViewModel): string | undefined {
  if (view.status !== 'empty' && view.status !== 'ready' && view.status !== 'completed') {
    return undefined
  }
  const notice = sanitizeNotification(view.notice ?? view.statusText)
  if (!notice || notice === 'ready' || notice === 'completed' || notice === 'ready for a message') {
    return undefined
  }
  return notice
}
