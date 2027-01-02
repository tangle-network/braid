type Fields = Readonly<Record<string, unknown>>
type Change = (value: unknown) => unknown

/**
 * A run's digests name the exact profile and request, of which an export shows a masked copy.
 * Only the places where Braid or a provider writes a digest are listed here. What a person, an
 * agent or a tool wrote stays as it is, digests and all: a prompt, a finding, an answer, a reason.
 * Import reads nothing that is left out.
 */
export function exportedRun(run: Fields): unknown {
  // The references to a provider's run serve nothing after import and hold its request's digest.
  const { controlRef: _run, retainedAdmission: _start, ...kept } = run
  return changed({
    receipt: exportedReceipt,
    error: withoutQuotedDigests,
    terminalReason: withoutQuotedDigests,
    nativeContinuationRefusal: withoutDigests,
    activity: each(exportedActivity),
    interactions: each(
      changed({
        request: changed({ binding: withoutDigests }, withoutOwnDigests),
        responseBinding: withoutDigests,
        responseOperation: changed(
          { automationRule: changed({ matcher: withoutOwnDigests }) },
          withoutOwnDigests,
        ),
      }),
    ),
  })(withoutOwnDigests(kept))
}

export const exportedBranch = withoutOwnDigests

export const exportedMessage = changed({ parts: each(exportedPart) })

/** An error is a provider's or Braid's own text, as every other part is somebody's words. */
export function exportedPart(part: Fields): unknown {
  return part.kind === 'error'
    ? changed({ text: withoutQuotedDigests, message: withoutQuotedDigests })(part)
    : part
}

/** The source digest of a handoff is the digest of the context it carried. */
export const exportedGraphEdge = changed({ provenance: withoutOwnDigests })

/** An analysis keeps its source with the source's digest, and its findings as they were found. */
export const exportedAnalysis = changed(
  {
    request: withoutOwnDigests,
    provenance: withoutOwnDigests,
    comparison: changed({ fields: exportedComparisonFields }),
    error: withoutQuotedDigests,
  },
  withoutOwnDigests,
)

/** Braid writes this whole text itself for an answered question. */
const ANSWER_DIGEST = /^answer-digest:(?:sha256:)?[0-9a-f]{64}$/u

export function exportedFeedbackDecision(decision: Fields): unknown {
  // Imported task judgments retain their chosen option, but not their trajectory.
  // Their feedback is the person’s reason, even when it looks like an answer marker.
  const taskJudgment = decision.chosenOption === 'accept' || decision.chosenOption === 'reject'
  const answered =
    !taskJudgment && typeof decision.feedback === 'string' && ANSWER_DIGEST.test(decision.feedback)
  return changed({
    taskTrajectory: changed({
      tags: withoutOwnDigests,
      metadata: withoutOwnDigests,
      attempts: each(changed({ artifact: withoutOwnDigests })),
    }),
  })(answered ? without(decision, ['feedback']) : decision)
}

// A bounded projection can omit a collection or replace it with a truncation marker.
const removeConversationDigests = changed({
  branches: each(exportedBranch),
  messages: each(exportedMessage),
  messageParts: each(exportedPart),
  runs: each(exportedRun),
  analyses: each(exportedAnalysis),
  graphEdges: each(exportedGraphEdge),
  feedbackDecisions: each(exportedFeedbackDecision),
})

export function exportedConversationContent(record: Fields): Fields {
  return removeConversationDigests(record) as Fields
}

/** A handoff's transfer holds digests at every depth beside a copy of messages the export has. */
function exportedRequest(value: unknown): unknown {
  return isFields(value)
    ? withoutOwnDigests(
        without(value, ['portableContextTransferRequest', 'portableContextTransferReceipt']),
      )
    : value
}

function exportedActivity(item: Fields): unknown {
  if (item.type === 'admission') return without(item, ['detail'])
  // The detail of a control is what a person asked for.
  return item.type === 'control' ? item : changed({ detail: withoutQuotedDigests })(item)
}

function exportedReceipt(value: unknown): unknown {
  if (!isFields(value)) return value
  const { requested, ...own } = value
  return {
    ...(withoutDigests(own) as Fields),
    ...(requested === undefined ? {} : { requested: exportedRequest(requested) }),
  }
}

const LEFT_OUT_OF_COMPARISONS = new Set<unknown>([
  'receipt.environment_id',
  'receipt.profile_digest',
  'run.environment_id',
])

/** A comparison names each value of the two receipts in a field of its own. */
function exportedComparisonFields(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value
    .filter((field) => !isFields(field) || !LEFT_OUT_OF_COMPARISONS.has(field.name))
    .map((field) =>
      isFields(field) && field.name === 'receipt.requested'
        ? changed({ baseline: exportedRequest, candidate: exportedRequest })(field)
        : field,
    )
}

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A CLI Bridge environment ID counts as a digest: its text encodes the digest of the exact
 * environment request, profile included. Braid's own environment ID is made from it.
 */
function isDigest([name, value]: readonly [string, unknown]): boolean {
  return typeof value === 'string' && /(?:digest|environmentId)$/iu.test(name)
}

const QUOTED_DIGEST =
  /(?<=\bchanged request digest for run "[^"\n]*" from "(?:sha256:[0-9a-f]{64}" to ")?)sha256:[0-9a-f]{64}(?=")/gu

/** The CLI Bridge client names two request digests in one error, when a run's digest changed. */
function withoutQuotedDigests(value: unknown): unknown {
  return typeof value === 'string' ? value.replace(QUOTED_DIGEST, '[digest]') : value
}

/** Applies `first` to a record, then each change to the field it is named for. */
function changed(changes: Readonly<Record<string, Change>>, first?: Change): Change {
  return (value) => {
    const record = first === undefined ? value : first(value)
    if (!isFields(record)) return record
    return Object.fromEntries(
      Object.entries(record).map(([name, item]) => {
        const change = Object.hasOwn(changes, name) ? changes[name] : undefined
        return [name, change === undefined ? item : change(item)]
      }),
    )
  }
}

function each(change: (item: Fields) => unknown): Change {
  return (value) =>
    Array.isArray(value) ? value.map((item) => (isFields(item) ? change(item) : item)) : value
}

function without(record: Fields, names: readonly string[]): Fields {
  return Object.fromEntries(Object.entries(record).filter(([name]) => !names.includes(name)))
}

/** Leaves out a record's own digest fields, and enters none of the values it holds. */
function withoutOwnDigests(value: unknown): unknown {
  if (!isFields(value)) return value
  return Object.fromEntries(Object.entries(value).filter((entry) => !isDigest(entry)))
}

/** Leaves out the digest fields at every depth, for a record that holds nobody's own words. */
function withoutDigests(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDigests)
  if (!isFields(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) => !isDigest(entry))
      .map(([name, item]) => [name, withoutDigests(item)]),
  )
}
