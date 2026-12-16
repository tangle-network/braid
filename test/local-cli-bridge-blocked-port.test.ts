import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import test from 'node:test'

import { startLocalCliBridge } from '../src/adapters/connections/local-cli-bridge-launcher.js'
import { loopbackTarget } from '../src/adapters/connections/local-cli-bridge-process.js'

// Kept because only a host that lets a user bind ports below 1024, a Tangle Sandbox, shows the
// failure, and the Beelink gates never do: Braid started a Bridge on port 9, which fetch refuses
// as a bad port, then polled its health for the whole 30 s start deadline before drawing
// anything (board #11600).
test('Braid never starts a Bridge on a port fetch refuses to reach', async () => {
  assert.equal(loopbackTarget('http://127.0.0.1:9'), undefined)
  assert.equal(loopbackTarget('http://localhost:6000/v1'), undefined)
  assert.equal(loopbackTarget('http://127.0.0.1:3344')?.port, '3344')

  let asked = 0
  const started = performance.now()
  const outcome = await startLocalCliBridge('http://127.0.0.1:9', {
    dataDirectory: tmpdir(),
    environment: {},
    fetch: async () => {
      asked += 1
      throw new TypeError('fetch failed', { cause: new Error('bad port') })
    },
  })
  assert.deepEqual(outcome, { status: 'remote' })
  assert.equal(asked, 0, 'Braid asked a Bridge it could never reach')
  assert.ok(performance.now() - started < 1_000)
})
