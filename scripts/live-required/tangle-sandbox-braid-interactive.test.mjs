import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BRAID_FOOTER } from './tangle-sandbox-braid-interactive.mjs'

// Kept because only a live release reaches this matcher otherwise: after a detach the proof waits
// for Braid's footer before it types into Braid, and a miss cost 0.3.31 two Live Evidence runs
// (49684285771, 49686797871) on a detach that had worked.
test("the interactive proof finds Braid's footer with or without the branch, and nothing else", () => {
  // Byte-exact from both failed runs: the run state on the right left the branch no room.
  const failedRuns =
    'Braid live tangle-sandbox · Pi · glm-5p3-flash · cloud                     waiting for you · /attach · input unavailable'
  assert.equal(failedRuns.length, 120)
  assert.ok(BRAID_FOOTER.test(`type / for commands · Alt+Enter newline · paste\n${failedRuns}`))
  assert.ok(
    BRAID_FOOTER.test(
      'Braid live tangle-sandbox · Pi · glm-5p3-flash · cloud · main      detached',
    ),
  )
  assert.ok(!BRAID_FOOTER.test('workspace · cloud sandbox'))
  assert.ok(!BRAID_FOOTER.test(' π  glm-5p3-flash\n > working on the cloud task\n esc interrupt'))
})
