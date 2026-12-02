import { sanitizeTerminalText } from './sanitize.js'

const MAX_TARGET_COLUMNS = 48

/**
 * Names what a tool call acted on, from the runtime tool part's normalized input only:
 * the command's first line, or the path relative to the workspace. Harness output is never read.
 * "Bash npm test", "Edit src/slugify.js"; the bare tool name when the input names no target.
 */
export function toolCallLabel(
  toolName: string,
  input: unknown,
  workspace: string | null | undefined,
): string {
  const name = sanitizeTerminalText(toolName)
  const target = toolCallTarget(input, workspace)
  return target === undefined ? name : `${name} ${target}`
}

export function toolCallTarget(
  input: unknown,
  workspace: string | null | undefined,
): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const fields = input as Readonly<Record<string, unknown>>
  const command = text(fields.command)
  if (command !== undefined) return clip(command.split('\n')[0] ?? '')
  const path = text(fields.file_path) ?? text(fields.filePath) ?? text(fields.path)
  if (path !== undefined) return clip(relativePath(path, workspace))
  const pattern = text(fields.pattern)
  if (pattern !== undefined) return clip(pattern)
  const url = text(fields.url)
  return url === undefined ? undefined : clip(url)
}

function relativePath(path: string, workspace: string | null | undefined): string {
  if (!path.startsWith('/')) return path
  if (workspace !== null && workspace !== undefined && workspace.length > 0) {
    const root = workspace.endsWith('/') ? workspace : `${workspace}/`
    if (path.startsWith(root)) return path.slice(root.length)
    if (path === workspace) return '.'
  }
  const base = path
    .split('/')
    .filter((segment) => segment.length > 0)
    .at(-1)
  return base === undefined ? '/' : `…/${base}`
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = sanitizeTerminalText(value).trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function clip(value: string): string {
  const characters = Array.from(value.trim())
  return characters.length <= MAX_TARGET_COLUMNS
    ? characters.join('')
    : `${characters.slice(0, MAX_TARGET_COLUMNS - 1).join('')}…`
}
