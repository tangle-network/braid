import { resolve } from 'node:path'

import { verifyLive10Candidate } from './publish-gate.mjs'

function required(name) {
  const value = process.env[name]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} is required`)
  return value
}

const repository = resolve(
  process.env.BRAID_RELEASE_CHECKOUT ?? new URL('../../', import.meta.url).pathname,
)
const expectedCommit = required('BRAID_RELEASE_EXPECT_COMMIT')
const expectedVersion = required('BRAID_RELEASE_EXPECT_VERSION')
// The commit the live evidence was collected for, checked out at its own path, when main moved
// past it during the release; by default the candidate commit itself.
const evidenceCommit = process.env.BRAID_RELEASE_EVIDENCE_COMMIT || expectedCommit
for (const [name, commit] of [
  ['BRAID_RELEASE_EXPECT_COMMIT', expectedCommit],
  ['BRAID_RELEASE_EVIDENCE_COMMIT', evidenceCommit],
])
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new Error(`${name} must be a full SHA`)

const result = await verifyLive10Candidate({
  repository,
  candidateRoot: resolve(required('BRAID_RELEASE_CANDIDATE_ROOT')),
  liveEvidenceRoot: resolve(required('BRAID_RELEASE_LIVE_EVIDENCE_ROOT')),
  expectedCommit,
  expectedVersion,
  evidenceCommit,
  evidenceRepository: resolve(process.env.BRAID_RELEASE_EVIDENCE_CHECKOUT || repository),
})
process.stdout.write(
  `LIVE-10 release gate passed for ${result.candidate.identity.gitCommit} ${result.candidate.identity.tarballSha256}${evidenceCommit === expectedCommit ? '' : ` with the identical package's live evidence from ${evidenceCommit}`}\n`,
)
