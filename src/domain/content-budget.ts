import { canonicalJson } from './canonical.js'
import { MAX_RUN_CONTENT_BYTES } from './redaction.js'
import { TRUNCATION_MARKER } from './secret-sanitizer.js'
import type { BraidRun } from './state.js'

// Tool content stops here, so a run full of tool output still has room for its answer.
const MAX_RUN_TOOL_BYTES = 384 * 1024

export interface ContentReservation {
  readonly run: BraidRun
  readonly value: string
}

export function reserveText(
  run: BraidRun,
  value: string,
  bound = MAX_RUN_CONTENT_BYTES,
): ContentReservation {
  const remaining = Math.max(0, bound - (run.contentBytes ?? 0))
  const bounded = utf8Prefix(value, remaining)
  const bytes = Buffer.byteLength(bounded, 'utf8')
  return {
    value: bounded,
    run: {
      ...run,
      contentBytes: (run.contentBytes ?? 0) + bytes,
      ...(bounded.length !== value.length ? { contentTruncated: true } : {}),
    },
  }
}

/** Longest failure cause kept past the content bound; providers' causes are cut to 400 characters. */
const MAX_CAUSE_BYTES = 4 * 1024

/**
 * Keep why a run ended even when the run already spent its content bound. A long run is the one
 * most likely to have spent it, and cutting its cause to nothing reads as "no cause was recorded".
 */
export function reserveCause(run: BraidRun, value: string): ContentReservation {
  const cause = utf8Prefix(value, MAX_CAUSE_BYTES)
  const reservation = reserveText(run, value)
  return reservation.value.length >= cause.length ? reservation : { run, value: cause }
}

export function reserveValue(
  run: BraidRun,
  value: unknown,
): { readonly run: BraidRun; readonly value: unknown } {
  const serialized = canonicalJson(value)
  const reservation = reserveText(run, serialized, MAX_RUN_TOOL_BYTES)
  if (reservation.value === serialized) return { run: reservation.run, value }
  return { run: reservation.run, value: TRUNCATION_MARKER }
}

export function utf8Prefix(value: string, bytes: number): string {
  if (bytes <= 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= bytes) return value
  let output = ''
  let used = 0
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > bytes) break
    output += character
    used += size
  }
  return output
}
