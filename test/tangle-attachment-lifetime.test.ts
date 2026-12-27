import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bindTangleTurnAttachments } from '../src/adapters/runtime/tangle-turn-attachments.js'

test('selected bytes live through their last requested part, then a resend verifies the source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'braid-part-life-'))
  try {
    const path = join(dir, 'sample')
    const selected = Buffer.from('selected')
    const digest = createHash('sha256').update(selected).digest('hex')
    const part = { type: 'file' as const, path }
    writeFileSync(path, selected)
    const bound = bindTangleTurnAttachments([part, part], (hash) => hash, 64)
    writeFileSync(path, 'later')
    assert.deepEqual(bound.read(digest), selected)
    assert.deepEqual(bound.read(digest), selected)
    assert.throws(() => bound.read(digest), /changed since admission/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('abandoning an admission releases all its unsent attachment bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'braid-abandon-'))
  try {
    const path = join(dir, 'sample')
    writeFileSync(path, 'private sample')
    const abort = new AbortController()
    const bound = bindTangleTurnAttachments(
      [{ type: 'file', path }], (hash) => hash, 64, undefined, abort.signal,
    )
    rmSync(path)
    abort.abort()
    const digest = createHash('sha256').update('private sample').digest('hex')
    assert.throws(() => bound.read(digest), /unavailable/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
