import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { liveFailureDirectory, retainLiveFailureRecord } from './live-failure-record.mjs'

function failedCohort() {
  return {
    status: 'failed',
    attempts: [
      {
        index: 1,
        proof: {
          status: 'failed',
          failure: {
            message: 'Proof permission response was not acknowledged',
            details: {
              missing: ['provider event cursor'],
              observed: { eventKinds: { 'run.started': 1 }, runStatus: 'running' },
            },
          },
          progress: {
            providerEnvironmentId: 'sandbox-new',
            firstControlRef: {
              environmentId: 'sandbox-new',
              sessionId: 'session-1',
              executionId: 'exec-1',
              runId: 'run-1',
              ignored: 'not-an-id',
            },
          },
          diagnostics: {
            firstProcess: {
              interactionTimeline: [
                { kind: 'run.interaction.responded', operationId: 'op-1', reason: 'unconfirmed' },
              ],
              errors: [{ code: 'CAPABILITY_UNAVAILABLE', message: 'could not confirm' }],
            },
          },
        },
      },
      {
        index: 0,
        proof: {
          status: 'passed',
          progress: { providerEnvironmentId: 'sandbox-ok' },
          diagnostics: {
            firstProcess: {
              interactionTimeline: [{ kind: 'run.interaction.responded', operationId: 'passed' }],
            },
          },
        },
      },
    ],
  }
}

test('a failed proof keeps interaction frames and sandbox ids outside the checkout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-failure-'))
  try {
    const checkout = join(root, 'checkout')
    const outside = join(root, 'state', 'kept')
    const path = await retainLiveFailureRecord(
      failedCohort(),
      { BRAID_LIVE_FAILURE_DIR: outside, XDG_STATE_HOME: join(root, 'unused') },
      checkout,
    )
    assert.equal(path.startsWith(`${outside}/`), true)
    const saved = JSON.parse(await readFile(path, 'utf8'))
    const failed = saved.attempts.find((attempt) => attempt.index === 1)
    const passed = saved.attempts.find((attempt) => attempt.index === 0)
    assert.equal(failed.sandboxIds.providerEnvironmentId, 'sandbox-new')
    assert.equal(failed.sandboxIds.firstControlRef.environmentId, 'sandbox-new')
    assert.equal(failed.sandboxIds.firstControlRef.executionId, 'exec-1')
    assert.equal(failed.sandboxIds.firstControlRef.runId, 'run-1')
    // safeJson redacts a key that matches session. The sandbox id is environmentId.
    assert.equal(failed.sandboxIds.firstControlRef.sessionId, '[REDACTED]')
    assert.equal(failed.sandboxIds.firstControlRef.ignored, undefined)
    assert.deepEqual(failed.failureDetails.missing, ['provider event cursor'])
    assert.equal(failed.failureDetails.observed.runStatus, 'running')
    assert.equal(passed.failureDetails, undefined)
    assert.equal(failed.interactionFrames[0].process, 'firstProcess')
    assert.equal(failed.interactionFrames[0].timeline[0].kind, 'run.interaction.responded')
    assert.equal(failed.interactionFrames[0].errors[0].code, 'CAPABILITY_UNAVAILABLE')
    assert.equal(passed.sandboxIds.providerEnvironmentId, 'sandbox-ok')
    assert.equal(passed.interactionFrames, undefined)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a directory inside the gate checkout is refused', () => {
  const directory = liveFailureDirectory(
    {
      BRAID_LIVE_FAILURE_DIR: '/tmp/gate/checkout/artifacts',
      XDG_STATE_HOME: '/tmp/gate/state',
    },
    '/tmp/gate/checkout',
  )
  assert.equal(directory, '/tmp/gate/state/braid-live-failures')
})

test('a passing cohort writes nothing', async () => {
  const path = await retainLiveFailureRecord({ status: 'passed', attempts: [] })
  assert.equal(path, undefined)
})
