import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { MAX_TURN_ATTACHMENTS, type TurnAttachment } from '../../domain/turn-input.js'

const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

/** `@path` and `@"path with spaces"` at a token start, as the composer's file completion writes. */
const REFERENCE = /(?<=^|\s)@(?:"([^"\n]+)"|([^\s"]+))/gu

/**
 * The files a composer message names with `@path`, as attachments. A reference that names no
 * regular file stays plain text, so `@someone` in a sentence attaches nothing.
 */
export async function composerAttachments(
  text: string,
  workspace: string | null,
): Promise<readonly TurnAttachment[]> {
  const attachments: TurnAttachment[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(REFERENCE)) {
    const path = await referencedFile(match[1] ?? match[2] ?? '', match[1] === undefined, workspace)
    if (path === undefined || seen.has(path)) continue
    seen.add(path)
    const mediaType = IMAGE_MEDIA_TYPES[extname(path).toLowerCase()]
    attachments.push(
      mediaType === undefined ? { type: 'file', path } : { type: 'image', path, mediaType },
    )
    if (attachments.length === MAX_TURN_ATTACHMENTS) break
  }
  return attachments
}

async function referencedFile(
  named: string,
  bare: boolean,
  workspace: string | null,
): Promise<string | undefined> {
  // A bare reference at the end of a clause carries its punctuation: `see @notes.txt.`
  const candidates = bare ? [named, named.replace(/[.,;:!?)\]]+$/u, '')] : [named]
  for (const candidate of new Set(candidates)) {
    const path = absolutePath(candidate, workspace)
    if (path !== undefined && (await isRegularFile(path))) return path
  }
  return undefined
}

function absolutePath(named: string, workspace: string | null): string | undefined {
  if (named.length === 0) return undefined
  if (named === '~' || named.startsWith('~/')) return join(homedir(), named.slice(1))
  if (isAbsolute(named)) return resolve(named)
  return workspace === null ? undefined : resolve(workspace, named)
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
