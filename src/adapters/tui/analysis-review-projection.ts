import type { AnalysisCitation, AnalysisRecord } from '../../domain/entities.js'
import type { BraidState } from '../../domain/state.js'
import type { AnalysisReviewView } from '../../views/shared/models.js'
import { sanitizeTerminalText } from '../../views/shared/sanitize.js'
import { toolCallDisplayLabel } from '../../views/shared/tool-call-target.js'

const MAX_QUOTE_COLUMNS = 60

/**
 * The review screen's reading of one analysis: findings with what each cites, named by the
 * transcript part the citation points to. Ids, digests and timings stay in the receipt.
 */
/** The parts of state a review reads; a pinned fixture result passes none. */
export type AnalysisReviewContext = Pick<
  BraidState,
  'messages' | 'analysisAttachments' | 'workspace'
>

export function analysisReviewFor(
  state: AnalysisReviewContext,
  analysis: AnalysisRecord,
): AnalysisReviewView {
  const parts = state.messages.flatMap((message) => message.parts)
  const sent = new Set(
    state.analysisAttachments
      .filter((attachment) => attachment.analysisId === analysis.id)
      .flatMap((attachment) => attachment.selectedFindings.map((finding) => finding.id)),
  )
  const citationCheck = (analysis.checks ?? analysis.provenance?.checks ?? []).find(
    (check) => check.id === 'citation-support',
  )
  const runner = analysis.provenance?.runner
  const model = analysis.provenance?.model
  return {
    ...(analysis.question === undefined
      ? {}
      : { question: sanitizeTerminalText(analysis.question) }),
    ...(analysis.recipe === undefined ? {} : { recipe: sanitizeTerminalText(analysis.recipe) }),
    ...(runner === undefined ? {} : { runner: sanitizeTerminalText(runner) }),
    ...(model === undefined ? {} : { model: sanitizeTerminalText(model) }),
    ...(analysis.source.complete
      ? {}
      : { sourceIncomplete: missingRangeLabel(analysis.source.missingHistory) }),
    citationCheckFailed: citationCheck?.status === 'failed',
    ...(analysis.error === undefined ? {} : { error: sanitizeTerminalText(analysis.error) }),
    findings: analysis.findings.map((finding) => {
      const first = finding.citations[0]
      const label = first === undefined ? undefined : citationLabel(first, parts, state.workspace)
      return {
        id: finding.id,
        title: sanitizeTerminalText(finding.text),
        quoted: finding.quoted && finding.citations.length > 0,
        ...(finding.severity === undefined || finding.severity === 'info'
          ? {}
          : { severity: finding.severity }),
        ...(label === undefined ? {} : { citation: label }),
        sent: sent.has(finding.id),
      }
    }),
  }
}

type TranscriptPart = BraidState['messages'][number]['parts'][number]

function citationLabel(
  citation: AnalysisCitation,
  parts: readonly TranscriptPart[],
  workspace: string | null,
): string | undefined {
  const part = parts.find(
    (candidate) =>
      (citation.runPartId !== undefined && candidate.id === citation.runPartId) ||
      (citation.partId !== undefined && String(candidate.id) === String(citation.partId)) ||
      (citation.eventId !== undefined && candidate.source?.eventId === String(citation.eventId)),
  )
  if (part?.toolName !== undefined) {
    const call =
      part.input !== undefined || part.callId === undefined
        ? part
        : (parts.find(
            (candidate) => candidate.callId === part.callId && candidate.input !== undefined,
          ) ?? part)
    return toolCallDisplayLabel(part.toolName, call.input, workspace)
  }
  if (citation.quote === undefined) return undefined
  const line = sanitizeTerminalText(citation.quote).replace(/\s+/gu, ' ').trim()
  if (line.length === 0) return undefined
  const characters = Array.from(line)
  return characters.length <= MAX_QUOTE_COLUMNS
    ? `“${line}”`
    : `“${characters.slice(0, MAX_QUOTE_COLUMNS - 1).join('')}…”`
}

function missingRangeLabel(range: AnalysisRecord['source']['missingHistory']): string {
  if (range === undefined) return 'part of the run is missing'
  return range.toSequence === undefined
    ? `events from ${range.fromSequence} on`
    : `events ${range.fromSequence}–${range.toSequence}`
}
