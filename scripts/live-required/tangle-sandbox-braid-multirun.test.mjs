import assert from 'node:assert/strict'
import { test } from 'node:test'

import { failedProofEvidenceLine } from './tangle-sandbox-braid-multirun.mjs'

const secret = `sk-${'a'.repeat(24)}`

test('a failed multi-run proof prints redacted phase timings and the last frame', () => {
  const line = failedProofEvidenceLine(
    {
      status: 'failed',
      error: 'branch A stream timed out after 300000ms',
      timings: { 'branch-a.stream': 300000 },
      phases: {
        'branch-a.send': { status: 'passed', elapsedMs: 1200 },
        'branch-a.stream': {
          status: 'failed',
          elapsedMs: 300000,
          error: 'branch A stream timed out after 300000ms',
        },
      },
      terminal: {
        phases: {
          failure: {
            screen: `token ${secret} on screen`,
            outputTail: `tail ${secret}`,
            latestFrame: { state: { runs: [{ status: 'running' }] } },
            exited: false,
          },
        },
      },
    },
    { TANGLE_API_KEY: secret },
  )
  assert.match(line, /^PROOF_EVIDENCE /u)
  const body = JSON.parse(line.slice('PROOF_EVIDENCE '.length))
  assert.equal(body.timings['branch-a.stream'], 300000)
  assert.equal(body.phases['branch-a.stream'].elapsedMs, 300000)
  assert.equal(body.phases['branch-a.stream'].status, 'failed')
  assert.match(body.terminalFrame.screen, /on screen/u)
  assert.equal(body.terminalFrame.latestFrame.state.runs[0].status, 'running')
  assert.equal(line.includes(secret), false)
})

test('a passed multi-run proof prints no failure evidence', () => {
  assert.equal(failedProofEvidenceLine({ status: 'passed' }, {}), '')
})
