/**
 * The managed trace-analysis launcher's readiness message names why the launcher did not
 * answer. On 11-29 Braid's full check on main failed once with "The managed trace-analysis
 * launcher could not be started." and nothing else, so a timeout, a failed spawn and a non-zero
 * exit could not be told apart (the probe itself answers in 0.1 to 0.2 s under 32 busy loops on
 * 16 cores, so a slow start is not the likely cause).
 *
 * | Probe result | Message ends with |
 * |---|---|
 * | timed out | `(no answer within 2000 ms).` |
 * | the process could not spawn (`EAGAIN`) | `(spawn failed: EAGAIN).` |
 * | exited 3 | `(exited 3).` |
 * | ok | ready, no message |
 *
 * The probe is the resolver's own port; the managed launcher is the bundled uv this checkout
 * installs, resolved as in production.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  type PythonCommandProbeResult,
  resolvePythonRunner,
} from '../src/adapters/analysis/python-runner.js'

async function launcherMessage(result: PythonCommandProbeResult): Promise<string | undefined> {
  const saved = process.env.BRAID_PYTHON
  delete process.env.BRAID_PYTHON
  try {
    const resolution = await resolvePythonRunner({ probe: async () => result })
    if (resolution.status === 'ready') return undefined
    assert.equal(resolution.status, 'python-probe-failed', JSON.stringify(resolution))
    return 'message' in resolution ? resolution.message : undefined
  } finally {
    if (saved === undefined) delete process.env.BRAID_PYTHON
    else process.env.BRAID_PYTHON = saved
  }
}

test('the managed launcher readiness message names why the launcher did not answer', async () => {
  const prefix = 'The managed trace-analysis launcher could not be started'
  assert.equal(
    await launcherMessage({ status: 'timed-out' }),
    `${prefix} (no answer within 2000 ms).`,
  )
  assert.equal(
    await launcherMessage({ status: 'failed', errorCode: 'EAGAIN' }),
    `${prefix} (spawn failed: EAGAIN).`,
  )
  assert.equal(await launcherMessage({ status: 'failed', exitCode: 3 }), `${prefix} (exited 3).`)
  assert.equal(await launcherMessage({ status: 'ok', exitCode: 0 }), undefined)
})
