/**
 * The sessions a runner started itself reach a client through the shipped entry: `braid rpc`
 * over one CLI Bridge connection. The Bridge is the runtime fixture; no model is called.
 *
 * cli-bridge lists them at `GET /v1/native-sessions` for one model route and working directory,
 * and the CLI Bridge provider reads that route in `provider.nativeSessions`. Braid asks for its
 * own workspace, answers the list in the Bridge's order without the entries it could not open,
 * and a Bridge that keeps sessions apart from its user says why it lists none.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import {
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

const runners = [
  { harness: 'claude-code', model: 'claude-opus-5-5' },
  { harness: 'codex', model: 'gpt-5.5' },
] as const

const NEWEST = '5f0c1d2e-7a41-4c1b-9a55-0123456789ab'
const OLDER = '7b9e4f10-2c33-4d8a-8e21-fedcba987654'

for (const { harness, model } of runners) {
  test(`braid rpc lists the sessions ${harness} started in the workspace`, {
    timeout: 180_000,
  }, async () => {
    const home = await createBraidRpcHome(`native-sessions-${harness}`)
    const bearer = randomBytes(24).toString('hex')
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends: [harness],
      listedNativeSessions: [
        {
          id: NEWEST,
          cwd: home.workspace,
          updated_at: '2026-12-13T18:04:00.000Z',
          title: 'Fix the tokenizer',
        },
        { id: OLDER, cwd: home.workspace, updated_at: '2026-12-12T09:30:00.000Z' },
        // Braid would refuse to open this text as a session, so it must not offer it.
        { id: 'not/a session', cwd: home.workspace, updated_at: '2026-12-11T00:00:00.000Z' },
      ],
      responseText: 'ANSWERED',
    })
    let rpc: BraidRpcProcess | undefined
    try {
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      const listed = await rpc.request('native_sessions', { params: {} })
      assert.equal(listed.type, 'ack', JSON.stringify(listed))
      assert.deepEqual((listed as { readonly result?: unknown }).result, [
        { id: NEWEST, updatedAt: '2026-12-13T18:04:00.000Z', title: 'Fix the tokenizer' },
        { id: OLDER, updatedAt: '2026-12-12T09:30:00.000Z' },
      ])
      // The Bridge was asked for this workspace on the profile's model route, with no limit.
      assert.equal(bridge.sessionLists.length, 1)
      assert.equal(bridge.sessionLists[0]?.cwd, rpc.workspace)
      assert.match(
        bridge.sessionLists[0]?.model ?? '',
        new RegExp(`${model.replace('.', '\\.')}$`, 'u'),
      )
      assert.equal(bridge.sessionLists[0]?.limit, null)

      const limited = await rpc.request('native_sessions', { params: { limit: 1 } })
      assert.equal(limited.type, 'ack', JSON.stringify(limited))
      assert.equal(bridge.sessionLists[1]?.limit, '1')

      // A listed id opens a conversation that continues that session.
      const opened = await rpc.request('new_conversation', {
        operationId: 'op-native-sessions-open',
        params: { nativeSessionId: NEWEST },
      })
      assert.equal(opened.type, 'ack', JSON.stringify(opened))
      // Listing started no session and no run on the Bridge.
      assert.equal(bridge.sessions.length, 0)
      assert.equal(bridge.requests.length, 0)
      await rpc.shutdown()
    } finally {
      await rpc?.kill()
      await bridge.close()
      await home.remove()
    }
  })
}

test('a Bridge that isolates sessions from the host user says why it lists none', {
  timeout: 120_000,
}, async () => {
  const { harness, model } = runners[0]
  const home = await createBraidRpcHome('native-sessions-isolated')
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    responseText: 'ANSWERED',
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const refused = await rpc.request('native_sessions', { params: {} })
    assert.equal(refused.type, 'error', JSON.stringify(refused))
    const { code, message } = refused as { readonly code?: string; readonly message?: string }
    assert.equal(code, 'CONNECTION_UNSUPPORTED', JSON.stringify(refused))
    assert.match(message ?? '', /does not list the runner's sessions/u)
    assert.match(message ?? '', /host_configuration "user"/u)
    assert.equal(bridge.sessionLists.length, 1)

    const invalid = await rpc.request('native_sessions', { params: { limit: 0 } })
    assert.equal(invalid.type, 'error', JSON.stringify(invalid))
    assert.equal(bridge.sessionLists.length, 1, 'a limit below one never reaches the Bridge')
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})
