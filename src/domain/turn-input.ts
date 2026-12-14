import { isAbsolute } from 'node:path'
import type { InputPart } from '@tangle-network/agent-interface'
import { renderInputPartsAsText } from '@tangle-network/agent-interface'

/**
 * A turn is its text plus the files and images sent with it. The parts are the canonical
 * agent-interface input parts; Braid adds no message shape of its own.
 */
export type TurnAttachment = Exclude<InputPart, { readonly type: 'text' }>
export type TurnInputPartType = InputPart['type']

export const MAX_TURN_ATTACHMENTS = 32
const MAX_ATTACHMENT_FIELD_LENGTH = 4096
const ATTACHMENT_FIELDS: readonly string[] = ['type', 'filename', 'mediaType', 'url', 'path']

export class TurnInputError extends Error {
  override readonly name = 'TurnInputError'
}

/** The whole input a provider receives: the text first, then each attachment in order. */
export function turnInputParts(
  text: string,
  attachments: readonly TurnAttachment[],
): readonly InputPart[] {
  return [...(text.length === 0 ? [] : [{ type: 'text' as const, text }]), ...attachments]
}

/** What a transcript shows for the user's turn, with each attachment named under the text. */
export function turnTranscriptText(
  text: string,
  attachments: readonly TurnAttachment[] | undefined,
): string {
  if (attachments === undefined || attachments.length === 0) return text
  return renderInputPartsAsText([...turnInputParts(text, attachments)])
}

/** The part types of a set of attachments, each named once. */
export function attachmentPartTypes(
  attachments: readonly TurnAttachment[],
): readonly TurnAttachment['type'][] {
  return [...new Set(attachments.map((attachment) => attachment.type))]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function attachmentFrom(value: Record<string, unknown>, label: string): TurnAttachment {
  const type = value.type
  if (type !== 'file' && type !== 'image')
    throw new TurnInputError(`${label}.type must be text, file or image`)
  // A runner receives a reference it opens itself, so inline file content would be dropped.
  if (value.content !== undefined)
    throw new TurnInputError(`${label}.content is not delivered to a runner; send the file's path`)
  const unknown = Object.keys(value).find((key) => !ATTACHMENT_FIELDS.includes(key))
  if (unknown !== undefined) throw new TurnInputError(`${label} contains unknown field ${unknown}`)
  const fields: Record<string, string> = {}
  for (const key of ATTACHMENT_FIELDS) {
    if (key === 'type' || value[key] === undefined) continue
    const field = value[key]
    if (
      typeof field !== 'string' ||
      field.length === 0 ||
      field.length > MAX_ATTACHMENT_FIELD_LENGTH ||
      /[\0\r\n]/u.test(field)
    )
      throw new TurnInputError(
        `${label}.${key} must be one non-empty line of at most ${MAX_ATTACHMENT_FIELD_LENGTH} characters`,
      )
    fields[key] = field
  }
  if (fields.path === undefined && fields.url === undefined)
    throw new TurnInputError(`${label} needs a path or a url`)
  if (fields.path !== undefined && !isAbsolute(fields.path))
    throw new TurnInputError(`${label}.path must be an absolute path the runner can read`)
  return { type, ...fields } as TurnAttachment
}

/**
 * Read untrusted input parts (an rpc field, a journal record) into a turn's text and its
 * attachments. Text parts join in order; every other part must be a canonical file or image part.
 */
export function parseTurnInputParts(
  value: unknown,
  label: string,
): { readonly text: string; readonly attachments: readonly TurnAttachment[] } {
  if (!Array.isArray(value) || value.length === 0)
    throw new TurnInputError(`${label} must be a non-empty array of input parts`)
  const texts: string[] = []
  const attachments: TurnAttachment[] = []
  for (const [index, part] of value.entries()) {
    const partLabel = `${label}[${index}]`
    if (!isRecord(part)) throw new TurnInputError(`${partLabel} must be an object`)
    if (part.type === 'text') {
      const unknown = Object.keys(part).find((key) => key !== 'type' && key !== 'text')
      if (unknown !== undefined)
        throw new TurnInputError(`${partLabel} contains unknown field ${unknown}`)
      if (typeof part.text !== 'string') throw new TurnInputError(`${partLabel}.text must be text`)
      if (part.text.length > 0) texts.push(part.text)
      continue
    }
    attachments.push(attachmentFrom(part, partLabel))
  }
  if (attachments.length > MAX_TURN_ATTACHMENTS)
    throw new TurnInputError(`${label} carries more than ${MAX_TURN_ATTACHMENTS} attachments`)
  return { text: texts.join('\n\n'), attachments }
}

/** Attachments alone, for a caller that keeps the turn's text in its own field. */
export function parseTurnAttachments(value: unknown, label: string): readonly TurnAttachment[] {
  if (!Array.isArray(value)) throw new TurnInputError(`${label} must be an array`)
  if (value.length === 0) return []
  const parsed = parseTurnInputParts(value, label)
  if (parsed.text.length > 0) throw new TurnInputError(`${label} must not carry text parts`)
  return parsed.attachments
}

/**
 * The turn a send names with `text`, canonical `parts`, or both. Text parts follow `text`.
 * A caller that sends neither gets a refusal naming the field.
 */
export function turnInputFrom(
  input: { readonly text?: unknown; readonly parts?: unknown },
  label: string,
): { readonly text: string; readonly attachments: readonly TurnAttachment[] } {
  if (input.parts === undefined) {
    if (typeof input.text !== 'string') throw new TurnInputError(`${label}.text must be a string`)
    return { text: input.text, attachments: [] }
  }
  if (input.text !== undefined && typeof input.text !== 'string')
    throw new TurnInputError(`${label}.text must be a string`)
  const parsed = parseTurnInputParts(input.parts, `${label}.parts`)
  const text = [input.text ?? '', parsed.text].filter((part) => part.length > 0).join('\n\n')
  return { text, attachments: parsed.attachments }
}
