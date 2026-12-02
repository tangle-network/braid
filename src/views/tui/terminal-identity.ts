import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import { runnerDisplayName } from '../shared/runner-display-name.js'
import { sanitizeTerminalText } from '../shared/sanitize.js'
import type { BraidTheme } from './theme.js'

export interface TerminalIdentityView {
  readonly workspace?: string | null
  readonly conversationTitle?: string | null
  readonly branch?: string | null
  readonly profileName: string
  readonly runner: string
  readonly model: string
  readonly backend?: string
  readonly connection: string
  readonly effort?: string
}

export function terminalContextModeForColumns(columns: number): 'narrow' | 'standard' | 'wide' {
  const safeColumns = Math.max(1, Math.floor(columns))
  if (safeColumns < 60) return 'narrow'
  if (safeColumns >= 100) return 'wide'
  return 'standard'
}

export function renderTerminalIdentity(
  theme: BraidTheme,
  identity: TerminalIdentityView,
  width: number,
): string[] {
  return [renderTerminalContext(theme, identity, [], width)]
}

/**
 * Renders the selected AgentProfile and where it runs beside the composer:
 * "Coding agent · Claude Code · sonnet · local". Hosts, limits, usage and ids belong
 * in /activity run details, not in the status line.
 */
export function renderTerminalContext(
  theme: BraidTheme,
  identity: TerminalIdentityView,
  right: readonly string[],
  width: number,
  priority: 'left' | 'right' = 'left',
): string {
  const safeWidth = Math.max(1, Math.floor(width))
  const mode = terminalContextModeForColumns(safeWidth)
  const synthetic = isSyntheticFixture(identity.model)
  const profile = terminalValuePart(theme, identity.profileName)
  const branchValue = cleanTerminalField(identity.branch)
  // Off main, the branch is where the next message goes, so every width names it.
  // Only a named branch reaches the status line; a raw branch id is bookkeeping.
  const branch =
    branchValue && branchValue !== 'main' && !/^branch-/u.test(branchValue)
      ? terminalValuePart(theme, branchValue)
      : ''
  if (mode === 'narrow') return fitTerminalColumns([profile, branch], right, safeWidth, priority)

  const runner = terminalValuePart(theme, runnerDisplayName(cleanTerminalField(identity.runner)))
  const model = synthetic ? '' : terminalValuePart(theme, compactModelName(identity.model))
  const place = terminalValuePart(theme, executionPlaceLabel(identity.backend, identity.connection))
  if (mode === 'standard') {
    return fitTerminalColumns([profile, runner, model, place, branch], right, safeWidth, priority)
  }

  const effortValue = synthetic ? '' : cleanTerminalField(identity.effort)
  const effort = effortValue ? terminalValuePart(theme, `think ${effortValue}`) : ''
  return fitTerminalColumns(
    [profile, runner, model, place, branch, effort],
    right,
    safeWidth,
    priority,
  )
}

export function isSyntheticFixture(value: string | null | undefined): boolean {
  return cleanTerminalField(value).toLocaleLowerCase() === 'fixture/deterministic'
}

function compactModelName(value: string): string {
  const safe = cleanTerminalField(value)
  const segments = safe.split('/').filter((segment) => segment.length > 0)
  return segments.at(-1) ?? safe
}

/** Says where the agent runs: on this machine, in a cloud sandbox, or through Tangle inference. */
function executionPlaceLabel(backend: string | undefined, connection: string): string {
  const provider = cleanTerminalField(backend).toLocaleLowerCase()
  const human = cleanTerminalField(connection)
  if (provider === 'tangle-sandbox' || /tangle sandbox/iu.test(human)) return 'cloud'
  if (provider === 'tangle-inference' || /tangle inference/iu.test(human)) return 'Tangle inference'
  if (
    provider === 'fixture' ||
    provider === 'deterministic' ||
    provider === 'deterministic fixture' ||
    provider === 'cli-bridge' ||
    /cli bridge|deterministic fixture/iu.test(human)
  )
    return 'local'
  return human || 'local'
}

export function cleanTerminalField(value: string | null | undefined): string {
  return value === undefined || value === null
    ? ''
    : sanitizeTerminalText(value)
        .replace(/[\n\t]+/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
}

export function terminalValuePart(theme: BraidTheme, value: string): string {
  const safe = cleanTerminalField(value)
  return safe ? theme.text(safe) : ''
}

export function fitTerminalAtomic(value: string, width: number): string {
  return truncateToWidth(value, width, '…')
}

function prefixes(parts: readonly string[], width: number, separator: string): readonly string[] {
  const present = parts.filter((part) => part.length > 0)
  const result = ['']
  let current = ''
  for (const part of present) {
    const candidate = current ? `${current}${separator}${part}` : part
    if (visibleWidth(candidate) > width) break
    result.push(candidate)
    current = candidate
  }
  return result
}

export function fitTerminalColumns(
  left: readonly string[],
  right: readonly string[],
  width: number,
  priority: 'left' | 'right' = 'left',
): string {
  const leftPrefixes = prefixes(left, width, ' · ')
  const rightPrefixes = prefixes(right, width, ' · ')
  let best = ''
  let bestScore = -1
  for (let leftIndex = 0; leftIndex < leftPrefixes.length; leftIndex += 1) {
    const leftValue = leftPrefixes[leftIndex] ?? ''
    for (let rightIndex = 0; rightIndex < rightPrefixes.length; rightIndex += 1) {
      const rightValue = rightPrefixes[rightIndex] ?? ''
      if (!leftValue && !rightValue) continue
      const gap = width - visibleWidth(leftValue) - visibleWidth(rightValue)
      if (leftValue && rightValue && gap < 2) continue
      const candidate =
        leftValue && rightValue
          ? `${leftValue}${' '.repeat(gap)}${rightValue}`
          : leftValue || rightValue
      const score =
        (leftValue && rightValue ? 1_000 : 0) +
        (priority === 'right' ? rightIndex * 10 + leftIndex : leftIndex * 10 + rightIndex)
      if (score > bestScore && visibleWidth(candidate) <= width) {
        best = candidate
        bestScore = score
      }
    }
  }
  return best
}
