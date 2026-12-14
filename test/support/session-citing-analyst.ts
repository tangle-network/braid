import type {
  AnalystFinding,
  ExactAnalystRunEvent,
  ExactAnalystRunResult,
} from '@tangle-network/agent-eval'
import type { EvalAnalystRequest } from '../../src/adapters/analysis/eval-analyst.js'
import type { AnalysisAnalyst } from '../../src/app/analysis-execution-session.js'

/** A claim and the words it quotes from the run's own record. */
export interface CitedClaim {
  readonly claim: string
  readonly quote: string
}

/**
 * Answers with fixed claims, each citing the span of the journaled transcript part that holds its
 * quote. It reads the frozen trace as a real analyst does, so a claim only stands when the run's
 * journal holds the part it quotes.
 */
export class SessionCitingAnalyst implements AnalysisAnalyst {
  constructor(private readonly claims: readonly CitedClaim[]) {}

  list() {
    return [
      {
        id: 'session-citer',
        description: 'Cites the transcript parts of a session',
        version: 'test',
        cost: { kind: 'deterministic' as const },
      },
    ]
  }

  resolveAnalystIds() {
    return ['session-citer']
  }

  async *stream(request: EvalAnalystRequest) {
    const page = await request.trace.store.queryTraces({ limit: 10 })
    const traceId = page.traces[0]?.trace_id ?? ''
    const spans = spanRecords(await request.trace.store.viewTrace({ trace_id: traceId }))
    const quotes = (span: { text: string }, quote: string): boolean =>
      span.text.includes('run.part.updated') && span.text.includes(quote)
    const spanFor = (quote: string): string =>
      spans.findLast((span) => quotes(span, quote))?.id ?? ''
    const result = {
      run_id: request.runId,
      correlation_id: 'terminal-session',
      started_at: '2026-12-01T00:00:00Z',
      ended_at: '2026-12-01T00:00:01Z',
      findings: this.claims.map(
        ({ claim, quote }, index) =>
          ({
            schema_version: '1.0.0',
            finding_id: `finding-${index + 1}`,
            analyst_id: 'session-citer',
            produced_at: '2026-12-01T00:00:00Z',
            severity: 'info',
            area: 'tool-use',
            claim,
            confidence: 0.9,
            evidence_refs: [
              { kind: 'span', uri: `trace://${traceId}/span/${spanFor(quote)}`, excerpt: quote },
            ],
          }) as AnalystFinding,
      ),
      per_analyst: [],
      total_cost_usd: 0,
      execution_plan: {},
      completion: { status: 'complete' },
    } as unknown as ExactAnalystRunResult
    yield { event: { type: 'run-completed', result } as unknown as ExactAnalystRunEvent, result }
  }
}

/** Every span in a trace view, with its own fields as text. */
function spanRecords(
  value: unknown,
  found: { id: string; text: string }[] = [],
): { id: string; text: string }[] {
  if (Array.isArray(value)) for (const item of value) spanRecords(item, found)
  else if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.span_id === 'string') {
      // A span's children are spans of their own: only this span's fields count as its text.
      const { children: _children, spans: _spans, ...own } = record
      found.push({ id: record.span_id, text: JSON.stringify(own) })
    }
    for (const item of Object.values(record)) spanRecords(item, found)
  }
  return found
}
