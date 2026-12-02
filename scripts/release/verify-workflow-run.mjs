import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assert } from '../release-evidence.mjs'

/**
 * Binds another workflow run to one release commit, fail-closed. A workflow_dispatch run's
 * head_sha is main's head when it was dispatched, which can be later than the commit it
 * released, so the run binds through what names the commit itself: its run-name
 * (display_title), the artifact named by the commit that the caller downloads from this run
 * id, and, for a candidate run, the signed endorsement statement commit=<commit>. head_sha
 * must be on main and contain the commit, checked in the exact release checkout.
 */
export async function verifyWorkflowRun({
  run,
  checkout,
  expectedWorkflow,
  expectedCommit,
  expectedBranch = 'main',
  endorsedRoot,
  expectedVersion,
}) {
  assert(typeof expectedWorkflow === 'string' && expectedWorkflow.length > 0)
  assert(
    /^[a-f0-9]{40}$/u.test(expectedCommit ?? ''),
    'BRAID_RELEASE_EXPECT_COMMIT must be a full SHA',
  )
  assert(expectedBranch === 'main', 'A release run binds only to the protected main branch')
  assert(run.path === expectedWorkflow, 'Actions run used another workflow')
  assert(run.event === 'workflow_dispatch', 'Actions run was not workflow_dispatch')
  assert(run.head_branch === expectedBranch, 'Actions run branch is not the protected main branch')
  assert(run.status === 'completed' && run.conclusion === 'success', 'Actions run did not succeed')
  assert(
    typeof run.display_title === 'string' &&
      run.display_title.split(/\s+/u).includes(expectedCommit),
    'Actions run name does not name the candidate commit',
  )
  assert(/^[a-f0-9]{40}$/u.test(run.head_sha ?? ''), 'Actions run has no full head SHA')
  assert(
    git(checkout, ['rev-parse', 'HEAD']) === expectedCommit,
    'Release checkout is not the candidate commit',
  )
  assert(
    isAncestor(checkout, run.head_sha, 'refs/remotes/origin/main'),
    'Actions run head is not on main',
  )
  assert(
    isAncestor(checkout, expectedCommit, run.head_sha),
    'Actions run head does not contain the candidate commit',
  )
  if (endorsedRoot !== undefined) {
    assert(expectedVersion, 'BRAID_RELEASE_EXPECT_VERSION is required with an endorsed root')
    const { verifySignedCandidate } = await import('./collect-speed-evidence.mjs')
    await verifySignedCandidate({
      repository: checkout,
      artifactRoot: endorsedRoot,
      commit: expectedCommit,
      version: expectedVersion,
    })
  }
  return { headSha: run.head_sha, branch: run.head_branch }
}

function git(checkout, args) {
  return execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim()
}

function isAncestor(checkout, ancestor, descendant) {
  try {
    execFileSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', ancestor, descendant], {
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  const runId = process.env.BRAID_RELEASE_RUN_ID
  const api = process.env.GITHUB_API_URL ?? 'https://api.github.com'
  assert(
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository ?? ''),
    'GITHUB_REPOSITORY is required',
  )
  assert(typeof token === 'string' && token.length > 0, 'GH_TOKEN is required')
  assert(/^\d+$/u.test(runId ?? ''), 'BRAID_RELEASE_RUN_ID must be a numeric run ID')
  const response = await fetch(`${api}/repos/${repository}/actions/runs/${runId}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  assert(response.ok, `GitHub Actions run lookup failed with HTTP ${response.status}`)
  const run = await response.json()
  const endorsedRoot = process.env.BRAID_RELEASE_ENDORSED_ROOT
  const result = await verifyWorkflowRun({
    run,
    checkout: resolve(process.env.BRAID_RELEASE_CHECKOUT ?? process.cwd()),
    expectedWorkflow: process.env.BRAID_RELEASE_EXPECT_WORKFLOW,
    expectedCommit: process.env.BRAID_RELEASE_EXPECT_COMMIT,
    expectedBranch: process.env.BRAID_RELEASE_EXPECT_BRANCH ?? 'main',
    endorsedRoot: endorsedRoot ? resolve(endorsedRoot) : undefined,
    expectedVersion: process.env.BRAID_RELEASE_EXPECT_VERSION,
  })
  process.stdout.write(
    `Verified ${run.path} run ${runId} for ${process.env.BRAID_RELEASE_EXPECT_COMMIT} (head ${result.headSha} on ${result.branch})\n`,
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
