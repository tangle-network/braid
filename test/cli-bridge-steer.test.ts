/**
 * Mid-turn steering through the shipped entry: `braid rpc` over one CLI Bridge connection, as a
 * client drives it. The Bridge is the runtime fixture and publishes, for the named runner, the
 * document cli-bridge publishes for a runner it keeps in one retained process. No model is called.
 *
 * Braid must take steering from that document through the provider, send the steer to the exact
 * running turn, and answer the client only after the Bridge acknowledges it.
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

for (const { harness, model } of runners) {
  test(`a steer sent while a ${harness} turn runs reaches that run through braid rpc and waits for the Bridge`, {
    timeout: 120_000,
  }, async () => {
    const home = await createBraidRpcHome(`steer-${harness}`)
    const bearer = randomBytes(24).toString('hex')
    const marker = `STEER_MARKER_${randomBytes(6).toString('hex')}`
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends: [harness],
      holdStreams: true,
      responseText: 'FIRST_OUTPUT',
    })
    let rpc: BraidRpcProcess | undefined
    try {
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      const sent = await rpc.request('send', {
        operationId: 'op-steer-proof-send',
        params: { text: 'Work until steered.' },
      })
      assert.equal(sent.type, 'ack', JSON.stringify(sent))

      // The turn runs in the runner's retained session, and Braid reports steering from the provider.
      const running = await rpc.until(
        'a streaming run whose turn reached the Bridge',
        ({ state }) =>
          bridge.requests.length === 1 &&
          state.runs.some((candidate) => candidate.status === 'streaming'),
      )
      assert.equal(bridge.sessions.length, 1, 'the turn did not open a retained Bridge session')
      assert.deepEqual(
        running.view.capabilities['run.steer'],
        { available: true, source: 'provider' },
        `${harness}: Braid does not report steering for a route whose Bridge document proves it`,
      )

      const steered = await rpc.request('steer', {
        operationId: 'op-steer-proof-steer',
        params: { text: marker },
      })
      assert.equal(steered.type, 'ack', JSON.stringify(steered))
      assert.equal(steered.type === 'ack' && steered.control, 'steer')
      assert.equal(steered.type === 'ack' && steered.outcome, 'accepted')
      // The acknowledgement followed the Bridge: by now it holds the steer for the exact run.
      const turn = bridge.requests.at(-1)
      assert.ok(turn)
      assert.equal(bridge.steers.length, 1)
      assert.equal(bridge.steers[0]?.message, marker)
      assert.equal(bridge.steers[0]?.operationId, 'op-steer-proof-steer')
      assert.equal(bridge.steers[0]?.sessionId, turn.sessionId)
      assert.equal(bridge.steers[0]?.run.runId, turn.runId)

      // A client retry of the same operation is answered from the journal, not sent again.
      const retried = await rpc.request('steer', {
        operationId: 'op-steer-proof-steer',
        params: { text: marker },
      })
      assert.equal(retried.type, 'ack', JSON.stringify(retried))
      assert.equal(retried.type === 'ack' && retried.outcome, 'accepted')
      assert.equal(bridge.steers.length, 1)

      bridge.complete()
      const finished = await rpc.until('a completed run', ({ state }) =>
        state.runs.some((candidate) => candidate.status === 'completed'),
      )
      assert.equal(finished.state.runs.length, 1, 'the steer started another run')
      // The marker exists only in the steer text; the same run's output carries it.
      assert.ok(
        finished.state.messages.some(
          (message) => message.role !== 'user' && message.text.includes(marker),
        ),
        JSON.stringify(finished.state.messages),
      )

      await rpc.shutdown()
    } finally {
      await rpc?.kill()
      await bridge.close()
      await home.remove()
    }
  })
}
