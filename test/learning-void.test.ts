/**
 * A void records that a promotion does not stand. It appends one version
 * row and leaves the profile file that lanes start from untouched.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AppError } from '../src/app/errors.js'
import { voidPromotedVersion } from '../src/app/learning/learning-actions.js'
import { LearningStore } from '../src/app/learning/learning-store.js'
import type { LearningVersion } from '../src/app/learning/learning-types.js'

const REASON = [
  'The gate could not refuse (base 4 of 6, keep split p=0.125,',
  'one task per family cannot fall), the seat was glm-5.3 rather',
  'than the served sonnet profile, and the measurement file was hand-merged.',
].join(' ')

function promoted(profilePath: string): LearningVersion {
  return {
    version: 'learn.2',
    action: 'promote',
    at: '2026-12-01T23:11:39.308Z',
    profileDigest: 'sha256:promoted',
    parentDigest: 'sha256:parent',
    profilePath,
    parentPath: profilePath,
    candidateId: 'candidate',
    measurementId: 'measurement',
    override: false,
    reason: 'promoted',
  }
}

test('void appends the reason and does not change the profile file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'learn-void-'))
  const store = new LearningStore(directory)
  const profilePath = join(store.ensure('profiles'), 'learn.2.json')
  writeFileSync(profilePath, '{"version":"learn.2"}\n')
  const before = readFileSync(profilePath)
  store.appendVersion(promoted(profilePath))
  const entry = voidPromotedVersion(store, 'learn.2', `  ${REASON}  `)
  assert.equal(entry.action, 'void')
  assert.equal(entry.version, 'learn.2')
  assert.equal(entry.reason, REASON)
  assert.equal(entry.profileDigest, 'sha256:promoted')
  assert.equal(entry.parentDigest, 'sha256:parent')
  assert.equal(entry.profilePath, profilePath)
  assert.deepEqual(readFileSync(profilePath), before)
  assert.deepEqual(
    store.versions().map((version) => version.action),
    ['promote', 'void'],
  )
})

test('void refuses a missing promotion, a blank reason, and a second void', () => {
  const directory = mkdtempSync(join(tmpdir(), 'learn-void-'))
  const store = new LearningStore(directory)
  store.appendVersion(promoted(join(directory, 'profiles', 'learn.2.json')))
  assert.throws(
    () => voidPromotedVersion(store, 'learn.9', REASON),
    (error: unknown) => error instanceof AppError && error.code === 'LEARNING_NOTHING_TO_VOID',
  )
  assert.throws(
    () => voidPromotedVersion(store, 'learn.2', '   '),
    (error: unknown) => error instanceof AppError && error.code === 'LEARNING_VOID_REASON',
  )
  voidPromotedVersion(store, 'learn.2', REASON)
  assert.throws(
    () => voidPromotedVersion(store, 'learn.2', REASON),
    (error: unknown) => error instanceof AppError && error.code === 'LEARNING_ALREADY_VOID',
  )
  assert.equal(store.versions().length, 2)
})
