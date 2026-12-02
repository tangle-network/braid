import assert from 'node:assert/strict'

// Keep these patterns aligned with src/domain/secret-sanitizer.ts.
const SECRET_ASSIGNMENT =
  /(^|[\s,;{[(])(?:password|passwd|passphrase|token|secret|credential|authorization|auth|key|api[_ -]*key|access[_ -]*key|private[_ -]*key|client[_ -]*secret|signature|cookie|header|query|fragment)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}\])}]*)/iu
const BEARER_ASSIGNMENT = /\bBearer(?:\s+|\s*=\s*)[^\s,;]*/iu
const BARE_CREDENTIAL =
  /(?:sk-[A-Za-z0-9_-]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{20,})/u

const PUBLIC_CREDENTIAL_PATTERNS = [
  ['credential assignment', SECRET_ASSIGNMENT],
  ['bearer credential', BEARER_ASSIGNMENT],
  ['bare credential', BARE_CREDENTIAL],
]

export function assertPublicCapture(value) {
  assert.equal(typeof value, 'string', 'Public capture must be text')
  for (const [label, pattern] of PUBLIC_CREDENTIAL_PATTERNS) {
    assert.doesNotMatch(value, pattern, `Public capture contains a ${label}`)
  }
  assert.doesNotMatch(value, /\b(?:fixture|deterministic)\b/iu)
  assert.doesNotMatch(value, /backend\s+fixture/iu)
  assert.doesNotMatch(value, /\b(?:unknown|not reported)\b/iu)
}

// A README or recording frame shows what a reader can act on. These patterns name
// the bookkeeping a public frame must not carry: internal ids, hashes, routes,
// timings, hosts, money and local paths. They add to the credential checks above.
const PRESENTABLE_FRAME_PATTERNS = [
  [
    'internal id',
    /\b(?:run|event|branch|analysis|session|conversation|environment|attachment|trajectory)-[0-9a-f]{6,}/iu,
  ],
  // Ids built from a name rather than a hash: connection-local-cli-bridge, branch-1, conv-1.
  // The tail must carry a digit or another hyphen, so prose such as "run-time" passes.
  [
    'named id',
    /\b(?:connection|conv|conversation|run|session|branch|environment|operation|message|profile|turn)-(?=[a-z0-9-]*[\d-])[a-z0-9][a-z0-9-]*/u,
  ],
  ['UUID', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu],
  ['runtime term', /\bprovider session\b|\bsource connection\b/iu],
  ['hex hash', /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/iu],
  ['middle-truncated id', /[0-9a-z]{3,}…[0-9a-f]{4,}/iu],
  ['ISO timestamp', /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u],
  ['raw milliseconds', /\b\d+(?:\.\d+)?ms\b/u],
  ['confidence score', /\bconfidence\b/iu],
  ['bookkeeping word', /\b(?:digest|frozen|recipe|route|analyst|sha256)\b/iu],
  ['provider/model route', /\b(?:tangle-router|claude-code|codex|opencode|pi)\/[\w.-]+/u],
  ['host or machine fact', /\.tangle\.sh\b|\bmachine \w/u],
  ['money', /\$\d/u],
  ['token caps', /\bcaps\b|\bvis \d|\breas \d/u],
  ['home or temp path', /(?:\/home\/|\/Users\/|\/root\/|\/tmp\/|\/private\/|\/var\/folders\/)/u],
  ['email address', /[\w.+-]+@[\w-]+\.[\w.-]+/u],
  ['headless command', /\bget_graph\b|\bpromote\b/u],
  ['graph relation label', /─(?:[a-z]+(?: [a-z]+)*|…)→/u],
]
const CONNECTION_NAME_PATTERNS = [['connection name', /Local CLI Bridge|\bbackend \w/u]]

export function presentableFrameProblems(value, { allowConnectionName = false } = {}) {
  const patterns = allowConnectionName
    ? PRESENTABLE_FRAME_PATTERNS
    : [...PRESENTABLE_FRAME_PATTERNS, ...CONNECTION_NAME_PATTERNS]
  const problems = []
  for (const [label, pattern] of patterns) {
    const match = pattern.exec(value)
    if (match !== null) problems.push(`${label}: ${JSON.stringify(match[0])}`)
  }
  return problems
}

export function assertPresentableFrame(value, options = {}) {
  assertPublicCapture(value)
  const problems = presentableFrameProblems(value, options)
  assert.deepEqual(problems, [], `Frame is not presentable:\n${problems.join('\n')}`)
}
