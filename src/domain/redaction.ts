import type { AgentProfile } from '@tangle-network/agent-interface'
import {
  redactStructuredValueWithNumericTelemetry,
  STRUCTURED_REDACTION_MARKER,
  StructuredValueLimitError,
} from './bounded-structured.js'
import {
  connectionCredentialReferenceProblem,
  isModelCredentialSource,
} from './connection-credential-references.js'
import type { AnalysisRecord } from './entities.js'
import { isEventId, isMessageId, isMessagePartId } from './ids.js'
import { persistedContextTransferEventRequest } from './portable-context-persistence.js'
import { providerCause, safeDiagnostic } from './provider-values.js'

export const MAX_PROFILE_BYTES = 16 * 1024 * 1024
// A profile that mounts a whole skill library holds hundreds of entries; the structured-value
// defaults (256 entries, depth 8) are sized for event payloads, not profiles.
export const MAX_PROFILE_ITEMS = 500_000
export const MAX_PROFILE_DEPTH = 32
/** The text one run keeps. */
export const MAX_RUN_CONTENT_BYTES = 512 * 1024
export const MAX_CONVERSATION_IMPORT_EVENT_BYTES = 4 * 1024 * 1024
// Leave room for the journal envelope inside SQLite's 4 MiB transaction limit.
export const MAX_ANALYSIS_EVENT_BYTES = 3 * 1024 * 1024

function analysisEvent(value: unknown): value is { readonly analysis: AnalysisRecord } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const kind = (value as { readonly kind?: unknown }).kind
  return kind === 'analysis.created' || kind === 'analysis.updated' || kind === 'analysis.completed'
}

function sameSourceIds(original: AnalysisRecord, redacted: AnalysisRecord): boolean {
  const source = original.sourceRange
  const safe = redacted.sourceRange
  if (source === undefined || safe === undefined) return source === safe
  for (const [field, valid] of [
    ['eventIds', isEventId],
    ['messageIds', isMessageId],
    ['messagePartIds', isMessagePartId],
  ] as const) {
    const before: readonly unknown[] = source[field]
    const after: unknown = safe[field]
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) {
      return false
    }
    if (before.some((id, index) => !valid(id) || id !== after[index])) return false
  }
  return true
}

export {
  isSensitiveFieldName,
  redactStructuredValue,
  redactStructuredValueWithNumericTelemetry,
} from './bounded-structured.js'
export { holdsRedactedText, redactSensitiveText, redactSensitiveUrls } from './secret-sanitizer.js'

/**
 * State and receipts keep this projection, and both must still be a canonical AgentProfile, so a
 * profile past the profile limits is refused by name instead of being cut down with markers.
 */
export function redactProfile(profile: Readonly<AgentProfile>): Readonly<AgentProfile> {
  const modelMetadata = publicModelMetadata(profile.model?.metadata)
  let redacted: unknown
  try {
    redacted = redactStructuredValueWithNumericTelemetry(profile, undefined, {
      maxBytes: MAX_PROFILE_BYTES,
      maxItems: MAX_PROFILE_ITEMS,
      maxDepth: MAX_PROFILE_DEPTH,
      overflow: 'reject',
    })
  } catch (error) {
    if (error instanceof StructuredValueLimitError) {
      throw new Error(
        `The AgentProfile exceeds Braid's profile ${error.limit} limit of ${error.bound}`,
        { cause: error },
      )
    }
    throw error
  }
  return removeProfileMetadata(redacted, [], modelMetadata) as Readonly<AgentProfile>
}

function removeProfileMetadata(
  value: unknown,
  path: readonly string[],
  modelMetadata: Readonly<Record<string, unknown>>,
): unknown {
  if (Array.isArray(value))
    return value.map((child) => removeProfileMetadata(child, path, modelMetadata))
  if (value === null || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key.toLowerCase() === 'metadata') {
      output[key] =
        path.length === 1 && path[0] === 'model'
          ? modelMetadata
          : { redacted: STRUCTURED_REDACTION_MARKER }
      continue
    }
    output[key] = removeProfileMetadata(child, [...path, key], modelMetadata)
  }
  return output
}

/** Keeps only the public output-token limit used by agent-runtime. */
function publicModelMetadata(value: unknown): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { redacted: STRUCTURED_REDACTION_MARKER }
  }
  const entries = Object.entries(value)
  const maxTokens = (value as Record<string, unknown>).maxTokens
  const validMaxTokens =
    typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens > 0
  const hasPrivateFields = entries.some(([key]) => key !== 'maxTokens')
  return {
    ...(validMaxTokens ? { maxTokens } : {}),
    ...(!validMaxTokens || hasPrivateFields ? { redacted: STRUCTURED_REDACTION_MARKER } : {}),
  }
}

/**
 * An error's own words, through the one credential redactor and bounded to one line.
 *
 * A typed error leads with its code. Collapsing every message that was not a bare code to
 * `PROVIDER_ERROR` hid causes: LIVE-07's exit printed only `PROVIDER_ERROR` for a latched storage
 * failure whose message named the run and the refused write. A `SyntaxError` keeps only its code:
 * `JSON.parse` quotes the rejected source text, which may hold an unrecognized secret.
 */
export function redactProviderError(error: unknown): string {
  const message =
    error instanceof SyntaxError
      ? ''
      : error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : ''
  const code =
    error instanceof Error ? safeDiagnostic((error as { readonly code?: unknown }).code, '') : ''
  const cause = providerCause(message)
  if (cause === undefined) return code || 'PROVIDER_ERROR'
  return code === '' || cause.startsWith(code) ? cause : `${code}: ${cause}`
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function valueAtPath(value: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((current, key) => recordValue(current)?.[key], value)
}

// Stream text that can fill an event's whole byte budget. The redactor spends one budget in key
// order and turns every string after the budget into '', so these fields go last.
const BUDGET_LAST_FIELDS = new Set(['pendingText', 'text'])

// The text a run gains with this event. It has its own budget, the bound on a whole run's content.
// A part update repeats the part's text so far before its delta: once that text neared the event's
// budget, every later delta came out as '', so the journal and the screen stopped at 64 KB while
// the provider went on. The repeated text stays in the event's budget: the reducer appends deltas.
const OWN_BUDGET_FIELDS = ['delta', 'finalText'] as const

/**
 * The event as the redactor should walk it: provider metadata (the event's journal identity) and
 * the text the run gains apart, and other long stream text after the short fields. A 66 KB
 * `run.finished.finalText` once emptied the `error`, `reason` and `provider.eventId` written
 * after it; storage refused the empty identity and ended fleet lanes with exit 75.
 */
function budgetOrderedEvent(event: unknown): {
  readonly provider: unknown
  readonly gained: Readonly<Record<string, string>>
  readonly ordered: unknown
} {
  if (event === null || typeof event !== 'object' || Array.isArray(event))
    return { provider: undefined, gained: {}, ordered: event }
  const entries = Object.entries(event)
  const provider = (event as { readonly provider?: unknown }).provider
  const gained: Record<string, string> = {}
  const fields =
    recordValue(event)?.kind === 'run.requested'
      ? [...OWN_BUDGET_FIELDS, 'text']
      : OWN_BUDGET_FIELDS
  for (const key of fields) {
    const value = (event as Readonly<Record<string, unknown>>)[key]
    if (typeof value === 'string') gained[key] = value
  }
  const kept = entries.filter(([key]) => key !== 'provider' && !Object.hasOwn(gained, key))
  return {
    gained,
    provider:
      provider !== null && typeof provider === 'object' && !Array.isArray(provider)
        ? provider
        : undefined,
    ordered: Object.fromEntries([
      ...kept.filter(([key]) => !BUDGET_LAST_FIELDS.has(key)),
      ...kept.filter(([key]) => BUDGET_LAST_FIELDS.has(key)),
      // A non-object provider is not event metadata; it shares the event's budget as before.
      ...entries.filter(
        ([key, value]) =>
          key === 'provider' &&
          (value === null || typeof value !== 'object' || Array.isArray(value)),
      ),
    ]),
  }
}

/** The redacted event in the input's key order, with the fields that were redacted apart. */
function restoreKeyOrder(
  event: unknown,
  redacted: unknown,
  provider: unknown,
  gained: Readonly<Record<string, unknown>>,
): unknown {
  if (
    event === null ||
    typeof event !== 'object' ||
    Array.isArray(event) ||
    redacted === null ||
    typeof redacted !== 'object' ||
    Array.isArray(redacted)
  )
    return redacted
  const source = redacted as Record<string, unknown>
  const output: Record<string, unknown> = {}
  for (const key of Object.keys(event)) {
    if (key === 'provider' && provider !== undefined) output[key] = provider
    else if (Object.hasOwn(gained, key)) output[key] = gained[key]
    else if (Object.hasOwn(source, key)) output[key] = source[key]
  }
  // Keys the redactor added, such as its truncation marker.
  for (const [key, value] of Object.entries(source))
    if (!Object.hasOwn(output, key)) output[key] = value
  return output
}

export function redactBraidEvent<T>(event: T): T {
  const canonicalTransfer = persistedContextTransferEventRequest(event)
  const transferPath = canonicalTransfer?.path
  const transfer = canonicalTransfer?.request
  const importEvent =
    event !== null &&
    typeof event === 'object' &&
    !Array.isArray(event) &&
    (event as { readonly kind?: unknown }).kind === 'conversation.imported'
  const isAnalysisEvent = analysisEvent(event)
  // The prompt also appears in the admission receipt. Redact both copies within the text limit
  // so neither spends the metadata budget needed by the provider session and receipt digests.
  const source = recordValue(event)
  const receipt = source?.kind === 'run.requested' ? recordValue(source.receipt) : undefined
  const requested = recordValue(receipt?.requested)
  const receiptText = requested?.text
  const metadata =
    typeof receiptText === 'string'
      ? { ...source, receipt: { ...receipt, requested: { ...requested, text: '' } } }
      : event
  const { provider, gained, ordered } = budgetOrderedEvent(metadata)
  const redacted = restoreKeyOrder(
    event,
    redactStructuredValueWithNumericTelemetry(
      ordered,
      undefined,
      importEvent
        ? { maxDepth: 32, maxItems: 500_000, maxBytes: MAX_CONVERSATION_IMPORT_EVENT_BYTES }
        : isAnalysisEvent
          ? { maxItems: 100_000, maxBytes: MAX_ANALYSIS_EVENT_BYTES }
          : { maxItems: 20_000 },
    ),
    provider === undefined
      ? undefined
      : redactStructuredValueWithNumericTelemetry(provider, 'provider', { maxItems: 20_000 }),
    Object.fromEntries(
      Object.entries(gained).map(([key, value]) => [
        key,
        redactStructuredValueWithNumericTelemetry(value, key, { maxBytes: MAX_RUN_CONTENT_BYTES }),
      ]),
    ),
  ) as T
  if (typeof receiptText === 'string') {
    const target = recordValue(valueAtPath(redacted, ['receipt', 'requested']))
    if (target === undefined) throw new RangeError('The admission receipt exceeds the event limit')
    target.text = redactStructuredValueWithNumericTelemetry(receiptText, 'text', {
      maxBytes: MAX_RUN_CONTENT_BYTES,
    })
  }
  if (isAnalysisEvent) {
    if (!analysisEvent(redacted) || !sameSourceIds(event.analysis, redacted.analysis)) {
      throw new RangeError('Analysis source identifiers exceed the bounded event payload')
    }
    if (Buffer.byteLength(JSON.stringify(redacted), 'utf8') > MAX_ANALYSIS_EVENT_BYTES) {
      throw new RangeError('Analysis event exceeds the bounded event payload')
    }
  }
  if (transferPath !== undefined && transfer !== undefined) {
    const parent = recordValue(valueAtPath(redacted, transferPath.slice(0, -1)))
    const key = transferPath.at(-1)
    if (parent === undefined || key === undefined)
      throw new RangeError('The canonical handoff event wrapper exceeds the durable payload limit')
    parent[key] = transfer
    if (Buffer.byteLength(JSON.stringify(redacted), 'utf8') > MAX_CONVERSATION_IMPORT_EVENT_BYTES)
      throw new RangeError('The canonical handoff event exceeds the durable payload limit')
  }
  restoreConnectionCredentialReferences(event, redacted)
  restoreModelCredentialSource(event, redacted)
  return redacted
}

/**
 * Keep the profile's model credential-source selector in a retained admission.
 *
 * An interactive admission carries the exact start request, including its profile, because Runtime
 * replays that request during recovery. `credentialSource` names how the provider supplies model
 * access ("managed" or "subscription") and never holds a credential, but its field name matches the
 * key-based rule, so redaction alone would replace it with a marker and the journal would refuse it.
 */
function restoreModelCredentialSource(event: unknown, redacted: unknown): void {
  const source = recordValue(event)
  if (source?.kind !== 'run.retained.admitted') return
  const path = ['admission', 'request', 'profile', 'model', 'metadata']
  const value = recordValue(valueAtPath(source, path))?.credentialSource
  if (!isModelCredentialSource(value)) return
  const target = recordValue(valueAtPath(redacted, path))
  if (target !== undefined) target.credentialSource = value
}

/**
 * Keep a saved connection's stored-secret names and model-seat reference in its journal event.
 *
 * Their field names match the key-based redaction rule, so redaction alone would replace them with
 * a marker and the replayed connection would lose its grants. The shared validator proves they hold
 * names and commands only; a record that fails it keeps the marker.
 */
function restoreConnectionCredentialReferences(event: unknown, redacted: unknown): void {
  const source = recordValue(event)
  if (source?.kind !== 'connection.upserted') return
  const connection = recordValue(source.connection)
  const options = recordValue(connection?.providerOptions)
  if (connection === undefined || options === undefined) return
  if (options.secrets === undefined && options.modelCredentials === undefined) return
  if (
    typeof connection.kind !== 'string' ||
    connectionCredentialReferenceProblem(connection.kind, options) !== undefined
  )
    return
  const target = recordValue(recordValue(recordValue(redacted)?.connection)?.providerOptions)
  if (target === undefined) return
  for (const key of ['secrets', 'modelCredentials'] as const) {
    if (options[key] !== undefined) target[key] = structuredClone(options[key])
  }
}
