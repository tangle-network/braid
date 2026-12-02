import { redactSensitiveText } from '../domain/redaction.js'
import type { RuntimeMessagePart } from '../domain/runtime-projection.js'
import { toolCallLabel } from '../views/shared/tool-call-target.js'

/** Each excerpt (a tool's output, an edit's old or new text, written content) is at most 2 KiB. */
export const MAX_TOOL_EXCERPT_BYTES = 2 * 1024
/** All tool text one context plan carries is at most 256 KiB; the newest tools are kept first. */
export const MAX_TOOL_TEXT_TOTAL_BYTES = 256 * 1024

export interface ToolTextBudget {
  remaining: number
}

export function toolTextBudget(): ToolTextBudget {
  return { remaining: MAX_TOOL_TEXT_TOTAL_BYTES }
}

/**
 * A tool call and its result as text another agent can use: what ran and on what, the change it
 * made, and its outcome with a bounded, redacted excerpt of the output. For example
 * "Tool request: Bash npm test" then "Tool result (exit 0): …", or
 * "Tool request: Edit src/slugify.js" with the removed and added text.
 */
export function portableToolText(
  part: RuntimeMessagePart,
  workspace: string | null | undefined,
  budget: ToolTextBudget,
): string {
  const label = redactSensitiveText(toolCallLabel(part.toolName ?? 'tool', part.input, workspace))
  const lines = [`Tool request: ${label}`, ...changeLines(part.input)]
  if (part.kind === 'tool-call') lines.push('Tool result: none recorded')
  else lines.push(resultLine(part))
  const full = lines.join('\n')
  const text =
    byteLength(full) <= budget.remaining
      ? full
      : `Tool request: ${label}\nTool result: omitted; this conversation's tool text exceeds the ${MAX_TOOL_TEXT_TOTAL_BYTES / 1024} KiB carry-over limit`
  budget.remaining = Math.max(0, budget.remaining - byteLength(text))
  return text
}

function resultLine(part: RuntimeMessagePart): string {
  const exit = exitCode(part.result)
  const failed =
    part.status === 'failed' ||
    part.error !== undefined ||
    (exit ?? 0) !== 0 ||
    reportsFailure(part.result)
  const outcome = failed
    ? exit === undefined
      ? 'failed'
      : `failed, exit ${exit}`
    : exit === undefined
      ? 'completed'
      : `exit ${exit}`
  const output = [part.error, resultText(part.result)]
    .filter((value): value is string => value !== undefined && value.trim() !== '')
    .join('\n')
  return output === '' ? `Tool result (${outcome})` : `Tool result (${outcome}): ${excerpt(output)}`
}

function changeLines(input: unknown): string[] {
  const fields = record(input)
  if (fields === undefined) return []
  const removed = stringField(fields, 'old_string', 'oldString', 'old_str')
  const added = stringField(fields, 'new_string', 'newString', 'new_str')
  if (removed !== undefined || added !== undefined)
    return [
      ...(removed === undefined ? [] : [`Removed: ${excerpt(removed)}`]),
      ...(added === undefined ? [] : [`Added: ${excerpt(added)}`]),
    ]
  const edits = fields.edits
  if (Array.isArray(edits)) return [`Edits: ${edits.length}`]
  const patch = stringField(fields, 'patch', 'diff')
  if (patch !== undefined) return [`Patch: ${excerpt(patch)}`]
  const content = stringField(fields, 'content')
  if (content !== undefined) return [`Content: ${excerpt(content)}`]
  return []
}

function resultText(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined
  if (typeof result === 'string') return result
  const fields = record(result)
  if (fields !== undefined) {
    const output = stringField(fields, 'stdout', 'output', 'content', 'text', 'result', 'message')
    const stderr = stringField(fields, 'stderr')
    if (output !== undefined || stderr !== undefined)
      return [
        output,
        stderr === undefined || stderr.trim() === '' ? undefined : `stderr: ${stderr}`,
      ]
        .filter((value): value is string => value !== undefined)
        .join('\n')
  }
  try {
    return JSON.stringify(result)
  } catch {
    return undefined
  }
}

function reportsFailure(result: unknown): boolean {
  const fields = record(result)
  return (
    fields !== undefined &&
    (fields.isError === true ||
      fields.is_error === true ||
      fields.status === 'error' ||
      fields.status === 'failed')
  )
}

function exitCode(result: unknown): number | undefined {
  const fields = record(result)
  if (fields === undefined) return undefined
  for (const key of ['exitCode', 'exit_code', 'exitStatus']) {
    const value = fields[key]
    if (typeof value === 'number' && Number.isInteger(value)) return value
  }
  return undefined
}

/** Redacted first, then cut at a character boundary within the byte cap and marked. */
function excerpt(value: string): string {
  const redacted = redactSensitiveText(value).trim()
  const total = byteLength(redacted)
  if (total <= MAX_TOOL_EXCERPT_BYTES) return redacted
  let used = 0
  let kept = ''
  for (const character of redacted) {
    const size = byteLength(character)
    if (used + size > MAX_TOOL_EXCERPT_BYTES) break
    used += size
    kept += character
  }
  return `${kept}… [truncated; ${total} bytes in all]`
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

function stringField(
  fields: Readonly<Record<string, unknown>>,
  ...keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = fields[key]
    if (typeof value === 'string') return value
  }
  return undefined
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}
