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

for (const { label, response, outcome, expected } of [
  {
    label: 'explains a known profile refusal',
    response: {
      status: 501,
      type: 'capability_denied',
      message: 'backend factory-droids cannot enforce agent_profile.permissions for this session',
    },
    outcome: 'failed',
    expected: "Factory Droids cannot enforce the profile's permission rules",
  },
  {
    label: 'reports the redacted Bridge reason and a fixed remedy for an unfamiliar refusal',
    response: {
      status: 503,
      type: 'unavailable',
      provider_dispatch: 'not_started',
      message: 'Model X not found for Bearer fixture-private-token',
      fix: 'fixture-private remedy',
    },
    outcome: 'failed',
    expected:
      'CLI Bridge could not start Factory Droids (HTTP 503): Model X not found for [redacted bearer]. Check the connection and session settings.',
  },
  {
    label: 'reconciles an admission error when dispatch is uncertain',
    response: {
      status: 501,
      type: 'capability_denied',
      provider_dispatch: 'unknown',
      message: '',
    },
    outcome: 'unknown',
    expected:
      'CLI Bridge could not start Factory Droids (HTTP 501). Check the connection and session settings.',
  },
] as const) {
  test(`the RPC client ${label}`, { timeout: 90_000 }, async () => {
    const harness = 'factory-droids'
    const model = 'default'
    const home = await createBraidRpcHome('profile-refusal')
    const bearer = 'scripted-bridge-test'
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends: [harness],
      sessionCreateRefusal: response,
    })
    let rpc: BraidRpcProcess | undefined
    try {
      rpc = await startBraidRpc({
        home,
        harness,
        model,
        endpoint: bridge.endpoint,
        bearer,
        profile: {
          name: 'Restricted tools',
          harness,
          model: { default: model },
          permissions: { bash: 'deny' },
        },
      })
      const sent = await rpc.request('send', {
        operationId: 'op-profile-denied',
        params: { text: 'Review the workspace.' },
      })
      assert.equal(sent.type, 'ack', JSON.stringify(sent))
      const { state } = await rpc.until('the refused turn', ({ state }) =>
        state.runs.some((run) => ENDED.includes(run.status)),
      )
      const run = state.runs.at(-1)
      assert.equal(run?.status, outcome, JSON.stringify(run))
      assert.ok(JSON.stringify(run).includes(expected), JSON.stringify(run))
      assert.doesNotMatch(JSON.stringify(state), /fixture-private|cli-bridge 501/iu)
      // Recovery asks for the session once more, and the Bridge refuses that too.
      if (outcome === 'unknown') assert.match(JSON.stringify(run), /recovery failed the same way/u)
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
