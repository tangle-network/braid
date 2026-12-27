import type { BraidEvent, ProviderEventMeta } from '../domain/events.js'
import { MAX_RUN_CONTENT_BYTES } from '../domain/redaction.js'
import { IncrementalSecretTextSanitizer } from '../domain/secret-sanitizer.js'
import type { BraidMessagePart, BraidState } from '../domain/state.js'
import type { RuntimeStreamSanitizer } from './run-stream-sanitizer.js'

type PartUpdate = Extract<BraidEvent, { kind: 'run.part.updated' }>

/** The canonical snapshot also supplies the prefix after a reconnect or a snapshot-only update. */
export function snapshotPartUpdate(
  runId: string,
  snapshot: string,
  part: BraidMessagePart,
  provider: ProviderEventMeta,
  state?: BraidState,
  streams?: RuntimeStreamSanitizer,
): PartUpdate {
  const previous = state?.messages
    .find((message) => message.runId === runId && message.role === 'assistant')
    ?.parts.find((item) => item.id === part.id)
  const spent = state?.runs.find((run) => run.id === runId)?.contentBytes ?? 0
  const otherBytes = Math.max(0, spent - Buffer.byteLength(previous?.text ?? ''))
  const available = Math.max(0, MAX_RUN_CONTENT_BYTES - otherBytes)
  const sanitizer = new IncrementalSecretTextSanitizer(available)
  const stable = sanitizer.push(snapshot)
  const preview = sanitizer.preview()
  const text = stable + preview
  const tail = sanitizer.finish()
  if (tail !== preview) streams?.rememberPartTail(runId, part.id, provider.eventId, tail)
  const offset = previous === undefined ? 0 : (previous.stableTextLength ?? -1)
  // A provider may replace its snapshot. Keep displaying corrections, but an append-only
  // subscriber cannot retract a previously committed prefix. Old journals lack the offset.
  const canAppend = offset >= 0 && stable.startsWith((previous?.text ?? '').slice(0, offset))
  return {
    kind: 'run.part.updated',
    runId,
    part: {
      ...part,
      text,
      stableTextLength: canAppend ? stable.length : -1,
    },
    delta: canAppend ? stable.slice(offset) : '',
    preview: canAppend ? preview : text,
    provider,
  }
}

/** A terminal run can commit each remaining sanitized preview, including after a restart. */
export function finishPartUpdates(
  state: BraidState,
  event: BraidEvent,
  partTail?: RuntimeStreamSanitizer['partTail'],
): PartUpdate[] {
  if (event.kind !== 'run.finished' || event.status === 'unknown') return []
  const { runId } = event
  if (state.missingHistory.some((range) => range.runId === runId)) return []
  const assistant = state.messages.find((item) => item.role === 'assistant' && item.runId === runId)
  return (assistant?.parts ?? []).flatMap((part): PartUpdate[] => {
    const offset = part.stableTextLength
    const text = part.text ?? ''
    if (offset === undefined || offset < 0 || part.status === 'complete') return []
    const delta = partTail?.(runId, part.id, part.source?.eventId) ?? text.slice(offset)
    if (!delta && offset === text.length) return []
    const completed = text.slice(0, offset) + delta
    const { text: _preview, ...fields } = part
    return [
      {
        kind: 'run.part.updated',
        runId,
        part: { ...fields, status: 'complete', stableTextLength: completed.length, text: completed },
        delta,
        preview: '',
      },
    ]
  })
}
