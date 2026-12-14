import type { AutocompleteItem } from '@earendil-works/pi-tui'
import { type NativeSessionSummary, parseNativeSessions } from '../../domain/native-sessions.js'
import type { UiDispatchResult } from '../shared/intents.js'
import { sanitizeTerminalText } from '../shared/sanitize.js'

/** The words after `/new` while a person is choosing a runner session: `--session <start of an id>`. */
const CHOOSING = /^--session(?:\s+(\S*))?$/u
/** One answer serves the keystrokes of one choice; a provider may start a runner to list. */
const LIST_FRESH_MS = 15_000
/** The list's label column holds this many characters; a runner's id is usually longer. */
const LABEL_WIDTH = 30

/**
 * Completions for `/new --session`: the sessions the runner started itself in this workspace,
 * newest first, each under its own id.
 *
 * The list opens only when it has a session to offer. Enter on an open list applies the choice
 * and does not send, so a list with nothing to choose would cost a person who typed the id by
 * hand a second Enter. A connection that cannot continue a runner session therefore shows no
 * list, and gives its reason when the conversation's first turn is refused.
 */
export function nativeSessionCompleter(
  list: () => Promise<UiDispatchResult>,
  now: () => number = Date.now,
): (argumentText: string) => Promise<AutocompleteItem[] | null> {
  let listed: { readonly at: number; readonly sessions: Promise<readonly NativeSessionSummary[]> }
  const sessions = (): Promise<readonly NativeSessionSummary[]> => {
    if (listed === undefined || now() - listed.at > LIST_FRESH_MS) {
      listed = {
        at: now(),
        sessions: list().then(
          (result) => (result.kind === 'accepted' ? parseNativeSessions(result.data) : []),
          () => [],
        ),
      }
    }
    return listed.sessions
  }
  return async (argumentText) => {
    const choosing = CHOOSING.exec(argumentText)
    if (choosing === null) return null
    const typed = choosing[1] ?? ''
    const offered = (await sessions()).filter(
      (session) => session.id.startsWith(typed) && session.id !== typed,
    )
    if (offered.length === 0) return null
    return offered.map((session) => ({
      value: `--session ${session.id}`,
      label: shownId(session.id),
      description: describe(session),
    }))
  }
}

/** The id as the list can show it whole: cut with a mark when it is longer than the column. */
export function shownId(id: string): string {
  return id.length <= LABEL_WIDTH ? id : `${id.slice(0, LABEL_WIDTH - 1)}…`
}

function describe(session: NativeSessionSummary): string {
  return [session.title, session.updatedAt === undefined ? undefined : when(session.updatedAt)]
    .filter((part): part is string => part !== undefined)
    .map((part) => sanitizeTerminalText(part))
    .join(' · ')
}

/** A provider's timestamp to the minute in UTC; text that is no timestamp stays as given. */
function when(updatedAt: string): string {
  const time = Date.parse(updatedAt)
  return Number.isNaN(time)
    ? updatedAt
    : `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}
