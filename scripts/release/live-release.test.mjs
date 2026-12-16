import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  accountSettle,
  keyExpiryWarning,
  linesForReport,
  movedMainPublish,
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

test("live evidence waits while another holder's recent boxes are on the account", () => {
  // Braid 0.3.30, 2026-12-15: the 10:02Z reading read SETTLED live=0 accountLive=4 and released
  // live evidence. The 4 were a lane's Terminal-Bench boxes under its own key; LIVE-07 counts the
  // whole account's active Sandboxes and failed twice as they came and went.
  const at = Date.parse('2026-12-15T10:02:01Z')
  const release = { apiKeyId: 'key_fz33u5RnO6Fgc-p6', now: at }
  const lane = ['09:43', '09:47', '09:51', '09:55'].map((time, index) => ({
    id: `sandbox-us1-lane${index}`,
    createdAt: `2026-12-15T${time}:00Z`,
    apiKeyId: 'key_QdBk197RyvHIdfeE',
    metadata: {},
  }))
  assert.equal(settleFromBoxes(selectSettleBoxes(lane, release), release).settled, true)
  const busy = accountSettle(lane, release)
  assert.equal(busy.settled, false)
  assert.equal(busy.live.length, 0)
  assert.equal(busy.foreign.length, 4)
  assert.equal(busy.foreignKeys, 'key_QdBk197RyvHIdfeE')

  assert.equal(accountSettle([], release).settled, true)
  const standing = lane.map((box) => ({ ...box, createdAt: '2026-12-15T08:30:00Z' }))
  assert.equal(accountSettle(standing, release).settled, true)

  const unreadable = { id: 'sandbox-us1-unknown', metadata: { owner: 'deploy-platform' } }
  const held = accountSettle([unreadable], release)
  assert.equal(held.settled, false)
  assert.equal(held.foreignKeys, 'unattributed')
  assert.equal(accountSettle([{ ...unreadable, createdAt: null }], release).settled, false)
})

test('keyExpiryWarning fires under 48h and when already expired', () => {
  assert.equal(keyExpiryWarning('2026-12-12T00:00:00Z', { now }), undefined)
  assert.match(keyExpiryWarning('2026-12-09T12:00:00Z', { now }), /^key expires in 16\.5 h /)
  assert.match(keyExpiryWarning('2026-12-07T00:00:00Z', { now }), /^key expired 43\.5 h ago /)
  assert.equal(keyExpiryWarning(undefined, { now }), undefined)
})

// Red-first for the release freeze (board #11593). The decision runs only inside a live release,
// after the 50-minute candidate and evidence, so no earlier check reaches it: a wrong stop
// re-freezes main for every merge, and a wrong go costs a publish run release.yml refuses.
test('a test, doc or script merge during the release keeps it publishable; a package change stops it', () => {
  assert.deepEqual(
    movedMainPublish({
      status: 'ahead',
      files: ['test/remote.test.ts', 'docs/09-delivery-plan.md', 'scripts/live-bridge/matrix.mjs'],
    }),
    { files: 3 },
  )
  for (const file of ['src/app/run-replay.ts', 'package.json', 'pnpm-lock.yaml', 'README.md'])
    assert.equal(
      movedMainPublish({ status: 'ahead', files: ['docs/x.md', file] }).stop,
      `with package changes (${file})`,
    )
  // These scripts build the package, so a change to them changes its bytes.
  for (const file of ['scripts/build-bundle.mjs', 'scripts/bundle-inputs.mjs'])
    assert.ok(movedMainPublish({ status: 'ahead', files: [file] }).stop)
  assert.ok(movedMainPublish({ status: 'diverged', files: [] }).stop)
  assert.ok(movedMainPublish({ status: 'ahead', files: Array(300).fill('docs/x.md') }).stop)
})
