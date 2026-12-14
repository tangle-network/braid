export function containsUnsafeControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      return true
    }
  }
  return false
}

const CANONICAL_ISO_DATE_TIME =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/u

export function isCanonicalIsoDateTime(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_ISO_DATE_TIME.test(value)) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

/**
 * One row of provider-reported text for a list: control characters become spaces, and text
 * past the limit ends in an ellipsis. Undefined when nothing printable is left.
 */
export function oneLine(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters never reach a terminal row
  const text = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim()
  if (text.length === 0) return undefined
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}
