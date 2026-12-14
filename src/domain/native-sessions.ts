import { oneLine } from './text.js'

/**
 * A session the runner started itself, outside Braid, as its provider lists it for one working
 * directory. Braid shows these so a conversation can be opened on one; it never invents one.
 */
export interface NativeSessionSummary {
  /** The runner's own session id; `/new --session <id>` continues it. */
  readonly id: string
  /** When the runner last wrote the session, as the provider reports it. */
  readonly updatedAt?: string
  /** The first line of the session's first prompt. */
  readonly title?: string
}

export const MAX_NATIVE_SESSIONS = 50
/** One token as the runner prints it, never free text. */
export const NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u
const MAX_TITLE = 120
const MAX_TIME = 40

/**
 * The sessions in a provider's answer, each listed once, in the provider's order. An entry
 * whose id Braid would refuse to open is dropped, never repaired.
 */
export function parseNativeSessions(value: unknown): readonly NativeSessionSummary[] {
  if (!Array.isArray(value)) return []
  const sessions: NativeSessionSummary[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (sessions.length === MAX_NATIVE_SESSIONS) break
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const { id, updatedAt, title } = entry as Record<string, unknown>
    if (typeof id !== 'string' || !NATIVE_SESSION_ID.test(id) || seen.has(id)) continue
    seen.add(id)
    const shown = oneLine(title, MAX_TITLE)
    const at = oneLine(updatedAt, MAX_TIME)
    sessions.push({
      id,
      ...(at === undefined ? {} : { updatedAt: at }),
      ...(shown === undefined ? {} : { title: shown }),
    })
  }
  return sessions
}
