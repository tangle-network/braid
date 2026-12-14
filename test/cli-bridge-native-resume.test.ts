/**
 * Opening a conversation on a session the runner started outside Braid, through the shipped
 * entry: `braid rpc` over one CLI Bridge connection. The Bridge is the runtime fixture; no model
 * is called.
 *
 * cli-bridge reads the runner's own session id from `provider_options.nativeSessionId` on the
 * session create and makes it part of the session's identity. Braid must send it with the create
 * of the conversation's first provider session, and must refuse when the route keeps no native
 * session, where a turn would start an empty session and answer without the history. The fixture
 * Bridge serves no continuation proof, so the second turn of such a session is covered at the
 * execution port in tui-native-resume.test.ts.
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
  test(`a ${harness} conversation opened on a runner session creates its Bridge session with that id`, {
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

      const sent = await rpc.request('send', {
        operationId: 'op-native-resume-send',
        params: { text: 'What did we decide?' },
      })
      assert.equal(sent.type, 'ack', JSON.stringify(sent))
      const settled = await rpc.until(
        'the turn to end',
        ({ state }) => state.runs.length === 1 && ENDED.includes(state.runs[0]?.status ?? ''),
      )
      assert.equal(settled.state.runs[0]?.status, 'completed', JSON.stringify(settled.state.runs))
      // The Bridge reads the runner's session from the create and keeps it in the session's
      // identity, so the create is where it must arrive, and nowhere in the turn.
      assert.equal(bridge.sessions.length, 1)
      assert.deepEqual(bridge.sessions[0]?.body.provider_options, { nativeSessionId })
      assert.equal(bridge.identityConflicts.length, 0)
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

test('a Bridge that isolates sessions from the host user says why the session cannot continue', {
  timeout: 120_000,
}, async () => {
  const { harness, model } = runners[0]
  const home = await createBraidRpcHome('native-resume-isolated')
  const bearer = randomBytes(24).toString('hex')
  // The body cli-bridge answers from `admitNativeResume` when its host configuration is isolated.
  const reason =
    'continuing a session the runner started needs host_configuration "user": it is the host user\'s own conversation'
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    nativeResumeRefusal: { status: 403, type: 'capability_denied', message: reason },
    responseText: 'ANSWERED',
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const opened = await rpc.request('new_conversation', {
      operationId: 'op-native-resume-isolated-open',
      params: { nativeSessionId: randomUUID() },
    })
    assert.equal(opened.type, 'ack', JSON.stringify(opened))
    const sent = await rpc.request('send', {
      operationId: 'op-native-resume-isolated-send',
      params: { text: 'Continue.' },
    })
    const settled = await rpc.until('the send to be refused or its run to end', ({ state }) =>
      state.runs.every((run) => ENDED.includes(run.status)),
    )
    // No session was made and no turn ran; the user reads the Bridge's own reason.
    assert.equal(bridge.sessions.length, 0)
    assert.equal(bridge.requests.length, 0)
    const told = JSON.stringify(settled.state)
    const at = told.search(/cli-bridge 403|"status":"failed"/u)
    assert.match(
      told,
      /continuing a session the runner started needs host_configuration/u,
      `${JSON.stringify(sent).slice(0, 160)} … ${told.slice(Math.max(0, at - 300), at + 900)}`,
    )
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})
