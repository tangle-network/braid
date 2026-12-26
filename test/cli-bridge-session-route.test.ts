/**
 * A conversation keeps the route its session began on, through the shipped entry: `braid rpc`
 * over one CLI Bridge connection. The Bridge is the runtime fixture; no model is called.
 *
 * cli-bridge binds a session id to the way its first turn ran and answers 409 when asked to turn
 * a session of one process per turn into a native one. A conversation begun before its runner's
 * route offered a native session must therefore answer its next turn the way it answered the
 * last, while a new conversation on the same route takes the native session.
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

function completedRuns(state: { readonly runs: readonly { readonly status: string }[] }): number {
  return state.runs.filter((run) => run.status === 'completed').length
}

for (const { harness, model } of runners) {
  test(`a ${harness} conversation begun one process per turn keeps answering after its route offers a native session`, {
    timeout: 180_000,
  }, async () => {
    const home = await createBraidRpcHome(`session-route-${harness}`)
    const bearer = randomBytes(24).toString('hex')
    // The route offers no native session yet; the test adds the runner below.
    const nativeRetainedBackends: string[] = []
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends,
      responseText: 'ANSWERED',
    })
    let rpc: BraidRpcProcess | undefined
    try {
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      const first = await rpc.request('send', {
        operationId: 'op-session-route-first',
        params: { text: 'First turn.' },
      })
      assert.equal(first.type, 'ack', JSON.stringify(first))
      await rpc.until('the first turn to complete', ({ state }) => completedRuns(state) === 1)
      assert.equal(bridge.requests.length, 1)
      assert.equal(bridge.sessions.length, 0, 'the first turn opened a native session')
      const sessionId = bridge.requests[0]?.body.session_id
      assert.equal(typeof sessionId, 'string')
      await rpc.shutdown()

      // The same Bridge now reports a native session for this runner, and a new Braid process
      // reads it, as after an upgrade.
      nativeRetainedBackends.push(harness)
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      const followUp = 'Second turn. '.repeat(7_200).trimEnd()
      const second = await rpc.request('send', {
        operationId: 'op-session-route-second',
        params: { text: followUp },
      })
      assert.equal(second.type, 'ack', JSON.stringify(second))
      const settled = await rpc.until(
        'the second turn to end',
        ({ state }) =>
          state.runs.length === 2 &&
          state.runs.every((run) => ['completed', 'failed', 'unknown'].includes(run.status)),
      )
      assert.deepEqual(
        settled.state.runs.map((run) => run.status),
        ['completed', 'completed'],
        JSON.stringify(settled.state.runs),
      )
      // Braid never asked the Bridge to make the old session native, and the turn continued it.
      assert.deepEqual(bridge.identityConflicts, [])
      assert.equal(bridge.sessions.length, 0)
      assert.equal(bridge.requests.length, 2)
      assert.equal(bridge.requests[1]?.body.session_id, sessionId)
      assert.ok(settled.state.messages.some((message) => message.text === followUp))

      // The turn after that reads the route from the run Braid just recorded, and still continues.
      const third = await rpc.request('send', {
        operationId: 'op-session-route-third',
        params: { text: 'Third turn.' },
      })
      assert.equal(third.type, 'ack', JSON.stringify(third))
      await rpc.until('the third turn to complete', ({ state }) => completedRuns(state) === 3)
      assert.equal(bridge.requests.length, 3)
      assert.equal(bridge.requests[2]?.body.session_id, sessionId)
      assert.equal(bridge.sessions.length, 0)

      // A new conversation on the same route takes the native session.
      const created = await rpc.request('new_conversation', {
        operationId: 'op-session-route-new',
        params: { title: 'Fresh' },
      })
      assert.equal(created.type, 'ack', JSON.stringify(created))
      const fresh = await rpc.request('send', {
        operationId: 'op-session-route-fresh',
        params: { text: 'A new conversation.' },
      })
      assert.equal(fresh.type, 'ack', JSON.stringify(fresh))
      const answered = await rpc.until(
        'the new conversation to answer in a native session',
        ({ state }) =>
          bridge.sessions.length === 1 &&
          state.runs.every((run) => ['completed', 'failed', 'unknown'].includes(run.status)),
      )
      assert.equal(
        answered.state.runs.at(-1)?.status,
        'completed',
        JSON.stringify(answered.state.runs),
      )
      assert.notEqual(bridge.sessions[0]?.id, sessionId)
      assert.deepEqual(bridge.identityConflicts, [])

      await rpc.shutdown()
    } finally {
      await rpc?.kill()
      await bridge.close()
      await home.remove()
    }
  })
}
