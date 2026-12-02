import type { AnalystFinding, EvidenceRef } from '@tangle-network/agent-eval'
import type { ToolSpan } from '@tangle-network/agent-eval/traces'
import type { FrozenAnalysisEvent, FrozenAnalysisEvidence } from '../../app/analysis-types.js'
import { AnalysisCitationError } from '../../app/analysis-types.js'
import { canonicalDigest } from '../../domain/canonical.js'
import type { AnalysisCitation, AnalysisFinding } from '../../domain/entities.js'
import type { EventId } from '../../domain/ids.js'
import {
  createCitationId,
  createEventId,
  isEventId,
  isMessagePartId,
} from '../../domain/ids-values.js'
import type { AnalysisTraceBundle, AnalysisTraceSpanReference } from './trace-store.js'
import { safeAnalysisText, safeAnalysisValue } from './trace-event-projection.js'
import { assertJsonValue } from '../../domain/invariants-base.js'
import { safePublicIdentifier } from '../../domain/provider-values.js'

function decodePart(value: string, label: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new AnalysisCitationError(`Citation ${label} is not valid URI encoding`)
  }
}

function eventId(value: string): EventId {
  if (isEventId(value)) return value
  return createEventId(`event-${canonicalDigest(value).slice(0, 40)}`)
}

function sourceEvent(evidence: FrozenAnalysisEvidence, id: string): FrozenAnalysisEvent {
  const event = evidence.events.find((candidate) => String(candidate.id) === id)
  if (event === undefined)
    throw new AnalysisCitationError(`Citation references missing event ${id}`)
  return event
}

function scalarStrings(value: unknown, seen = new Set<object>()): readonly string[] {
  if (typeof value === 'string') return [value]
  if (value === null || typeof value !== 'object') return []
  if (seen.has(value)) return []
  seen.add(value)
  const values = Array.isArray(value) ? value : Object.values(value)
  return values.flatMap((item) => scalarStrings(item, seen))
}

function eventText(event: FrozenAnalysisEvent): string {
  return scalarStrings(event.event).join('\n')
}

function runtimeSpan(evidence: FrozenAnalysisEvidence, traceId: string, spanId: string): ToolSpan {
  const span = evidence.runtime?.spans.find(
    (candidate) => candidate.runId === traceId && candidate.spanId === spanId,
  )
  if (span === undefined) {
    throw new AnalysisCitationError(`Citation references missing Runtime span ${traceId}/${spanId}`)
  }
  return span
}

function eventContainsExcerpt(event: FrozenAnalysisEvent, excerpt: string): boolean {
  return scalarStrings(event.event).some((value) => value.includes(excerpt))
}

function messageText(evidence: FrozenAnalysisEvidence, messageId: string): string {
  const message = evidence.messages.find((candidate) => String(candidate.id) === messageId)
  if (message === undefined)
    throw new AnalysisCitationError(`Citation references missing message ${messageId}`)
  return message.text
}

function partText(evidence: FrozenAnalysisEvidence, partId: string): string {
  const part = evidence.messageParts.find((candidate) => String(candidate.id) === partId)
  if (part === undefined)
    throw new AnalysisCitationError(`Citation references missing message part ${partId}`)
  switch (part.kind) {
    case 'text':
    case 'reasoning':
      return part.text
    case 'tool-result':
      return part.summary
    case 'warning':
    case 'error':
      return part.message
    case 'artifact':
    case 'unknown':
      return part.summary
    case 'tool-call':
      return JSON.stringify(part.arguments)
    case 'file':
      return part.path ?? part.filename ?? ''
    case 'image':
      return part.altText ?? ''
  }
}

function assertExcerpt(event: FrozenAnalysisEvent, excerpt: string | undefined): void {
  if (excerpt === undefined) return
  if (excerpt.length === 0 || !eventContainsExcerpt(event, excerpt)) {
    throw new AnalysisCitationError(
      `Citation excerpt does not occur in frozen event ${String(event.id)}`,
    )
  }
}

function spanReference(bundle: AnalysisTraceBundle, spanId: string): AnalysisTraceSpanReference {
  const reference = bundle.spans.find((candidate) => candidate.spanId === spanId)
  if (reference === undefined)
    throw new AnalysisCitationError(`Citation references missing span ${spanId}`)
  return reference
}

function sourceEventForSpan(
  evidence: FrozenAnalysisEvidence,
  span: AnalysisTraceSpanReference,
  excerpt: string | undefined,
): FrozenAnalysisEvent {
  const candidates = span.eventIds.map((id) => sourceEvent(evidence, id))
  if (excerpt === undefined) {
    const source = candidates[0]
    if (source === undefined)
      throw new AnalysisCitationError(`Citation span ${span.spanId} has no frozen event`)
    return source
  }
  const source = candidates.find((candidate) => eventContainsExcerpt(candidate, excerpt))
  if (source === undefined) {
    throw new AnalysisCitationError(
      `Citation excerpt does not occur in frozen events for span ${span.spanId}`,
    )
  }
  return source
}

function traceMatches(evidence: FrozenAnalysisEvidence, traceId: string): boolean {
  return (
    traceId === String(evidence.source.runId) ||
    traceId === String(evidence.source.trace?.id) ||
    traceId === `braid://run/${String(evidence.source.runId)}`
  )
}

function citationForEvent(
  evidence: FrozenAnalysisEvidence,
  ref: EvidenceRef,
  sourceId: string,
  partId?: string,
): AnalysisCitation {
  const source = sourceEvent(evidence, sourceId)
  assertExcerpt(source, ref.excerpt)
  const digest = canonicalDigest({ sourceId, partId, ref })
  const citationPartId = partId !== undefined && isMessagePartId(partId) ? partId : undefined
  // A span names the run's transcript part; keep it so the review can say what was cited.
  const runPartId =
    partId !== undefined && citationPartId === undefined ? safePublicIdentifier(partId) : undefined
  return {
    id: createCitationId(`citation-${digest.slice(0, 40)}`),
    eventId: eventId(sourceId),
    ...(citationPartId === undefined ? {} : { partId: citationPartId }),
    ...(runPartId === undefined ? {} : { runPartId }),
    ...(ref.excerpt === undefined ? {} : { quote: ref.excerpt }),
  }
}

export function resolveEvidenceRef(
  evidence: FrozenAnalysisEvidence,
  bundle: AnalysisTraceBundle,
  ref: EvidenceRef,
): AnalysisCitation {
  if (ref.kind === 'span') {
    const match = /^trace:\/\/([^/]+)\/span\/([^/?#]+)$/u.exec(ref.uri)
    if (match === null) throw new AnalysisCitationError(`Citation span URI is invalid: ${ref.uri}`)
    const traceId = decodePart(match[1] ?? '', 'trace id')
    const spanId = decodePart(match[2] ?? '', 'span id')
    if (evidence.runtime !== undefined) {
      const span = runtimeSpan(evidence, traceId, spanId)
      if (
        ref.excerpt !== undefined &&
        !scalarStrings(span).some((v) => v.includes(ref.excerpt ?? ''))
      ) {
        throw new AnalysisCitationError(`Citation excerpt does not occur in Runtime span ${spanId}`)
      }
      return {
        id: createCitationId(`citation-${canonicalDigest({ traceId, spanId, ref }).slice(0, 40)}`),
        span: { traceId, spanId },
        ...(ref.excerpt === undefined ? {} : { quote: ref.excerpt }),
      }
    }
    if (!traceMatches(evidence, traceId)) {
      throw new AnalysisCitationError(
        `Citation references trace ${traceId} outside the frozen source`,
      )
    }
    const span = spanReference(bundle, spanId)
    const source = sourceEventForSpan(evidence, span, ref.excerpt)
    return citationForEvent(evidence, ref, String(source.id), span.partId)
  }

  if (ref.kind === 'event') {
    const match = /^(?:event:\/\/|braid:\/\/event\/)([^/?#]+)$/u.exec(ref.uri)
    if (match === null) throw new AnalysisCitationError(`Citation event URI is invalid: ${ref.uri}`)
    return citationForEvent(evidence, ref, decodePart(match[1] ?? '', 'event id'))
  }

  if (ref.kind === 'artifact') {
    const match = /^artifact:\/\/([^/?#]+)$/u.exec(ref.uri)
    if (match === null)
      throw new AnalysisCitationError(`Citation artifact URI is invalid: ${ref.uri}`)
    const artifactId = decodePart(match[1] ?? '', 'artifact id')
    const event = evidence.events.find(
      (candidate) =>
        candidate.event.kind === 'run.artifact' && candidate.event.artifactId === artifactId,
    )
    if (event === undefined)
      throw new AnalysisCitationError(`Citation references missing artifact ${artifactId}`)
    return citationForEvent(evidence, ref, String(event.id))
  }

  throw new AnalysisCitationError(`Citation kind '${ref.kind}' has no resolvable frozen source`)
}

export function mapAnalystFinding(
  evidence: FrozenAnalysisEvidence,
  bundle: AnalysisTraceBundle,
  finding: AnalystFinding,
): AnalysisFinding {
  const refs = finding.evidence_refs ?? []
  const citations = refs.map((ref) => resolveEvidenceRef(evidence, bundle, ref))
  const findingSeverity = finding.severity
  const metadata = safeAnalysisValue(finding.metadata ?? null)
  assertJsonValue(metadata)
  return {
    id: finding.finding_id,
    text: finding.claim,
    ...(finding.recommended_action === undefined
      ? {}
      : { recommendedAction: safeAnalysisText(finding.recommended_action) }),
    ...(finding.validation_plan === undefined
      ? {}
      : { validationPlan: safeAnalysisText(finding.validation_plan) }),
    ...(finding.metadata === undefined ? {} : { metadata }),
    ...(findingSeverity === undefined ? {} : { severity: findingSeverity }),
    ...(finding.confidence === undefined ? {} : { confidence: finding.confidence }),
    citations,
    supported: refs.length > 0 && citations.length === refs.length,
  }
}

/** Re-checks a persisted citation against the exact evidence that produced it. */
export function validateAnalysisCitation(
  evidence: FrozenAnalysisEvidence,
  citation: AnalysisCitation,
): void {
  let text: string | undefined
  if (citation.span !== undefined) {
    text = scalarStrings(runtimeSpan(evidence, citation.span.traceId, citation.span.spanId)).join(
      '\n',
    )
  }
  if (citation.eventId !== undefined) {
    text = eventText(sourceEvent(evidence, String(citation.eventId)))
  }
  if (citation.messageId !== undefined) {
    text = messageText(evidence, String(citation.messageId))
  }
  if (citation.partId !== undefined) {
    const part = evidence.messageParts.find((candidate) => candidate.id === citation.partId)
    if (part === undefined) {
      if (citation.eventId === undefined) {
        throw new AnalysisCitationError(
          `Citation references missing message part ${String(citation.partId)}`,
        )
      }
    } else {
      text = partText(evidence, String(citation.partId))
    }
  }
  if (text === undefined) {
    throw new AnalysisCitationError(`Citation ${String(citation.id)} has no frozen source target`)
  }
  if (citation.start !== undefined && citation.start > text.length) {
    throw new AnalysisCitationError(`Citation ${String(citation.id)} starts outside its source`)
  }
  if (citation.end !== undefined && citation.end > text.length) {
    throw new AnalysisCitationError(`Citation ${String(citation.id)} ends outside its source`)
  }
  if (citation.start !== undefined && citation.end !== undefined && citation.end < citation.start) {
    throw new AnalysisCitationError(`Citation ${String(citation.id)} has an inverted range`)
  }
  if (citation.quote !== undefined && !text.includes(citation.quote)) {
    throw new AnalysisCitationError(
      `Citation ${String(citation.id)} quote is absent from frozen source`,
    )
  }
}
