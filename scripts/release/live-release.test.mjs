import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  keyExpiryWarning,
  linesForReport,
  selectSettleBoxes,
  settleFromBoxes,
} from './live-release.mjs'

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

const now = Date.parse('2026-12-08T19:30:00Z')
const young = new Date(now - 60_000).toISOString()
const old = new Date(now - 20 * 60_000).toISOString()

test('unfiltered account list stays BUSY on foreign young boxes (pre-fix settle)', () => {
  const foreignYoung = {
    id: 'sbx_foreign',
    createdAt: young,
    metadata: { owner: 'deploy-platform' },
  }
  assert.equal(settleFromBoxes([foreignYoung], { now }).settled, false)
})

test('settle ignores foreign BUSY boxes when only braid-owned boxes count', () => {
  const foreignYoung = {
    id: 'sbx_foreign',
    createdAt: young,
    metadata: { owner: 'deploy-platform' },
  }
  const foreignNoMeta = { id: 'sbx_smoke', createdAt: young, metadata: {} }
  const selected = selectSettleBoxes([foreignYoung, foreignNoMeta], { apiKeyId: 'key_release' })
  assert.equal(selected.length, 0)
  const decision = settleFromBoxes(selected, { now })
  assert.equal(decision.settled, true)
  assert.equal(decision.live, 0)
})

test('settle stays BUSY when our own braid box is young', () => {
  const ownYoung = {
    id: 'sbx_ours',
    createdAt: young,
    metadata: { owner: 'braid', lifecycle: 'retained' },
  }
  const foreignYoung = {
    id: 'sbx_foreign',
    createdAt: young,
    metadata: { owner: 'deploy-platform' },
  }
  const selected = selectSettleBoxes([ownYoung, foreignYoung], { apiKeyId: 'key_release' })
  assert.deepEqual(
    selected.map((box) => box.id),
    ['sbx_ours'],
  )
  const decision = settleFromBoxes(selected, { now })
  assert.equal(decision.settled, false)
  assert.ok(decision.newestAgeMin < 10)
})

test('creating-key attribution wins over braid labels when present', () => {
  const ours = {
    id: 'sbx_key_ours',
    createdAt: young,
    apiKeyId: 'key_release',
    metadata: { owner: 'braid' },
  }
  const otherBraid = {
    id: 'sbx_other_braid',
    createdAt: young,
    apiKeyId: 'key_other',
    metadata: { owner: 'braid' },
  }
  const selected = selectSettleBoxes([ours, otherBraid], { apiKeyId: 'key_release' })
  assert.deepEqual(
    selected.map((box) => box.id),
    ['sbx_key_ours'],
  )
})

test('an aged braid box alone is SETTLED', () => {
  const ownOld = {
    id: 'sbx_old',
    createdAt: old,
    metadata: { owner: 'braid' },
  }
  const decision = settleFromBoxes(selectSettleBoxes([ownOld]), { now })
  assert.equal(decision.settled, true)
})

test('keyExpiryWarning fires under 48h and when already expired', () => {
  assert.equal(keyExpiryWarning('2026-12-12T00:00:00Z', { now }), undefined)
  assert.match(
    keyExpiryWarning('2026-12-09T12:00:00Z', { now }),
    /^key expires in 16\.5 h /,
  )
  assert.match(keyExpiryWarning('2026-12-07T00:00:00Z', { now }), /^key expired 43\.5 h ago /)
  assert.equal(keyExpiryWarning(undefined, { now }), undefined)
})
