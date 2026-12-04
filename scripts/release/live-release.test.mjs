import assert from 'node:assert/strict'
import { test } from 'node:test'

import { linesForReport } from './live-release.mjs'

test('a failed live run keeps EVIDENCE measurements ahead of the report excerpt', () => {
  const text = [
    'beelink-gate: probing',
    'EVIDENCE SLEEP_CANCEL_MS 18432',
    'live-tangle rc=1 seconds=706 end=2026-12-04T03:45:45Z',
    `PROOF_EVIDENCE ${'x'.repeat(4000)}`,
  ].join('\n')
  const lines = linesForReport(text)
  assert.equal(lines[0], 'EVIDENCE SLEEP_CANCEL_MS 18432')
  assert.equal(lines.includes('live-tangle rc=1 seconds=706 end=2026-12-04T03:45:45Z'), true)
  assert.equal(
    lines.some((line) => line.startsWith('PROOF_EVIDENCE ')),
    true,
  )
  assert.equal(
    lines.some((line) => line.startsWith('beelink-gate: probing')),
    false,
  )
})
