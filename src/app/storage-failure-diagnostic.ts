import { redactSensitiveText } from '../domain/redaction.js'

/**
 * Where a latched storage failure came from. The latch keeps only its message on screen, and an
 * intermittent one (tangle-network/braid#261, "Invalid replay cursor") could not be traced from
 * the message alone. Frames name Braid's own files and functions; every absolute path is cut to
 * its package part (`src/…`, `dist/…`, `node_modules/<package>/…`), so no home directory or
 * workspace path is kept.
 */
export interface StorageFailureDiagnostic {
  readonly at: string
  readonly name: string
  readonly message: string
  readonly frames: readonly string[]
}

const MAX_FRAMES = 24
const MAX_FRAME_LENGTH = 300
const PATH = /(?:file:\/\/)?(\/[^\s():]+)/gu

export function describeStorageFailure(error: unknown, at: string): StorageFailureDiagnostic {
  const failure = error instanceof Error ? error : undefined
  const stack = typeof failure?.stack === 'string' ? failure.stack : ''
  const name = failure?.name ?? 'Error'
  // A SyntaxError keeps only its name: JSON.parse quotes the rejected text (docs/07).
  const said = failure?.message ?? 'Storage failure'
  const message = name === 'SyntaxError' ? name : said
  return {
    at,
    name,
    message: redactSensitiveText(message).slice(0, 512),
    frames: stack
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('at '))
      .slice(0, MAX_FRAMES)
      .map(shortFrame),
  }
}

function shortFrame(frame: string): string {
  const cut = frame.replace(PATH, (_, path: string) => packagePath(path))
  return redactSensitiveText(cut).slice(0, MAX_FRAME_LENGTH)
}

function packagePath(path: string): string {
  const modules = path.lastIndexOf('/node_modules/')
  if (modules !== -1) return path.slice(modules + 1)
  const own = /\/((?:src|dist|test|scripts)\/.+)$/u.exec(path)
  return own?.[1] ?? path.slice(path.lastIndexOf('/') + 1)
}
