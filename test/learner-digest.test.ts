/**
 * The learner's procedure revision is agent-eval's canonical digest.
 * JSON.stringify of the same settings follows key insertion order, so it is a
 * different identity.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { hashCanonical } from '@tangle-network/agent-eval/ledger-core'
import {
  DEFAULT_LEARNER_SETTINGS,
  learnerDigest,
  learnerProfile,
  learnerSettings,
} from '../src/app/learning/learner-profile.js'

test('learnerDigest follows hashCanonical and not JSON.stringify', () => {
  const settings = learnerSettings(learnerProfile(DEFAULT_LEARNER_SETTINGS))
  const digest = learnerDigest(DEFAULT_LEARNER_SETTINGS)
  assert.equal(digest, hashCanonical(settings))
  const dumped = `sha256:${createHash('sha256')
    .update(JSON.stringify(settings), 'utf8')
    .digest('hex')}`
  assert.notEqual(digest, dumped)
})
