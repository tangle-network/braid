/**
 * Opening a conversation on a session the runner started outside Braid, through the shipped
 * entry: `braid rpc` over one CLI Bridge connection. The Bridge is the runtime fixture; no model
 * is called.
 *
 * cli-bridge reads the runner's own session id from `provider_options.nativeSessionId` on the
 * session create and makes it part of the session's identity. Braid must send it with the first
 * turn's create and with every later create of that session, and must refuse when the route keeps
 * no native session, where a turn would start an empty session and answer without the history.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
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

const ENDED = ['completed', 'failed', 'unknown']

for (const { harness, model } of runners) {
  test(`a ${harness} conversation opened on a runner session sends that session id with every create`, {
    timeout: 180_000,
  }, async () => {
    const home = await createBraidRpcHome(`native-resume-${harness}`)
    const bearer = randomBytes(24).toString('hex')
    const nativeSessionId = randomUUID()
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends: [harness],
      responseText: 'ANSWERED',
    })
    let rpc: BraidRpcProcess | undefined
    try {
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      const opened = await rpc.request('new_conversation', {
        operationId: 'op-native-resume-open',
        params: { title: 'Resumed', nativeSessionId },
      })
      assert.equal(opened.type, 'ack', JSON.stringify(opened))

      for (const [index, text] of ['First turn.', 'Second turn.'].entries()) {
        const sent = await rpc.request('send', {
          operationId: `op-native-resume-send-${index}`,
          params: { text },
        })
        assert.equal(sent.type, 'ack', JSON.stringify(sent))
        const settled = await rpc.until(
          `turn ${index + 1} to end`,
          ({ state }) =>
            state.runs.length === index + 1 &&
            state.runs.every((run) => ENDED.includes(run.status)),
        )
        // The second create of the session must match the first, or the Bridge refuses it.
        assert.deepEqual(
          settled.state.runs.map((run) => run.status),
          Array.from({ length: index + 1 }, () => 'completed'),
          JSON.stringify(settled.state.runs),
        )
      }
      assert.equal(bridge.sessions.length, 1, 'both turns belong to one Bridge session')
      assert.deepEqual(bridge.sessions[0]?.body.provider_options, { nativeSessionId })
      await rpc.shutdown()
    } finally {
      await rpc?.kill()
      await bridge.close()
      await home.remove()
    }
  })
}

test('a route that keeps no native session refuses to open a conversation on a runner session', {
  timeout: 120_000,
}, async () => {
  const { harness, model } = runners[0]
  const home = await createBraidRpcHome('native-resume-refused')
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    responseText: 'ANSWERED',
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const opened = await rpc.request('new_conversation', {
      operationId: 'op-native-resume-refused-open',
      params: { nativeSessionId: randomUUID() },
    })
    assert.equal(opened.type, 'ack', JSON.stringify(opened))
    const sent = await rpc.request('send', {
      operationId: 'op-native-resume-refused-send',
      params: { text: 'Continue.' },
    })
    const settled = await rpc.until('the send to be refused or its run to end', ({ state }) =>
      state.runs.every((run) => ENDED.includes(run.status)),
    )
    // No turn reached the Bridge, and the reason names what the route lacks.
    assert.equal(bridge.requests.length, 0)
    assert.equal(bridge.sessions.length, 0)
    assert.match(
      `${JSON.stringify(sent)}${JSON.stringify(settled.state.runs)}`,
      /cannot resume a claude-code session/u,
    )
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})
