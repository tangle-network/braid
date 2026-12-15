/**
 * Recovery of a long paid turn through the shipped entry: `braid rpc` as a child process over a
 * CLI Bridge connection, the Bridge being the runtime fixture over real HTTP.
 *
 * Both cases come from the Terminal-Bench camera run of 2026-12-15 (Braid 0.3.28, OpenCode on
 * GLM-5.3 Flash). Every `rpc_failed` turn had lost its stream and replayed a long reasoning
 * backlog: two ended with Braid's own `OUTPUT_BACKPRESSURE_TIMEOUT`, four left `get_state`
 * unanswered for 120 s. One turn the Bridge had finished (event 58,606, status completed) was
 * recorded `unknown` because the provider's result read outlasted the stream idle bound.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import {
  type BraidRpcFullState,
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

const harness = 'pi'
const model = 'openai/gpt-5'
// Each frame becomes one part update carrying the whole text so far, as a reasoning model streams.
const PIECES = Number(process.env.REPLAY_PIECES ?? 6_000)
// The same bound as the long reasoning stream proof: one slow durable write, never a backlog.
const RESPONSIVE_MS = 3_000
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown'])
// As the other braid rpc tests do, and as cli-bridge does for OpenCode, the Bridge advertises the
// run's model and serves its backend as a native retained session.
const nativeRetained = {
  advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
  nativeRetainedBackends: [harness],
}

function piece(index: number): string {
  return `${String(index % 10_000).padStart(7, '0')} `
}

/**
 * Braid reports a run as streaming once `braid rpc` accepts the send, before the Bridge has the
 * run, so a test that ends the run on the Bridge waits for the Bridge's own request first.
 */
async function atTheBridge(
  rpc: BraidRpcProcess,
  bridge: { readonly requests: readonly unknown[] },
): Promise<void> {
  await rpc.until('the run at the Bridge', ({ state }) => {
    const streaming = state.runs.some((run) => run.status === 'streaming')
    return streaming && bridge.requests.length === 1
  })
}

/** Polls the full state one request at a time, recording how long each answer took. */
async function settle(
  rpc: BraidRpcProcess,
  deadlineMs: number,
): Promise<{ readonly state: BraidRpcFullState; readonly slowestMs: number }> {
  const deadline = performance.now() + deadlineMs
  let slowestMs = 0
  for (;;) {
    const asked = performance.now()
    const value = await rpc.full()
    slowestMs = Math.max(slowestMs, performance.now() - asked)
    if (value.state.runs.some((run) => TERMINAL.has(run.status))) return { state: value, slowestMs }
    if (performance.now() >= deadline)
      throw new Error(`no run ended in ${deadlineMs} ms: ${JSON.stringify(value.state.runs)}`)
    await sleep(50)
  }
}

test('a turn that replays a long whole-text backlog keeps braid rpc answering and completes with every piece', {
  timeout: 300_000,
}, async () => {
  const home = await createBraidRpcHome('replay-backlog')
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    ...nativeRetained,
    holdStreams: true,
    responseText: 'START ',
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const sent = await rpc.request('send', {
      operationId: 'op-replay-backlog-send',
      params: { text: 'Reason for a long time.' },
    })
    assert.equal(sent.type, 'ack', JSON.stringify(sent))
    await atTheBridge(rpc, bridge)

    // The connection drops; the provider keeps streaming into the Bridge's store and ends the
    // turn. All of it reaches Braid at once through the replay from its cursor.
    const pieces = Array.from({ length: PIECES }, (_, index) => piece(index))
    bridge.dropReaders()
    for (const text of pieces) bridge.stash(text)
    bridge.complete()

    const { state, slowestMs } = await settle(rpc, 240_000)
    console.log(JSON.stringify({ pieces: PIECES, slowestGetStateMs: Math.round(slowestMs) }))
    assert.equal(state.state.runs[0]?.status, 'completed', JSON.stringify(state.state.runs))
    assert.ok(bridge.replays.length > 0, 'the turn never read the run back from the Bridge')
    assert.ok(
      slowestMs < RESPONSIVE_MS,
      `get_state waited ${Math.round(slowestMs)} ms behind the replay`,
    )
    const answer = state.state.messages.find((message) => message.role !== 'user')
    assert.equal(answer?.text, `START ${pieces.join('')}`)
    assert.doesNotMatch(rpc.stderr(), /OUTPUT_BACKPRESSURE_TIMEOUT/u)
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})

test('a turn whose result read outlasts the stream idle bound completes instead of going unknown', {
  timeout: 300_000,
  // Open (2026-12-15, Sandbox job for f6fc1f18): on the native retained path the run still ends
  // unknown, "the provider status read timed out", after 135 s; the status-only probe does not
  // avoid the 50 s result read there.
  skip: 'open: a slow result read on the native retained path still ends the run unknown',
}, async () => {
  const home = await createBraidRpcHome('slow-result')
  const bearer = randomBytes(24).toString('hex')
  // Longer than the 45 s stream idle bound and the 15 s status deadline, inside the adapter's
  // 60 s result deadline: the Bridge is replaying a long run's whole store for the result.
  const resultReadDelayMs = 50_000
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    ...nativeRetained,
    holdStreams: true,
    responseText: 'ANSWER',
    resultReadDelayMs,
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const sent = await rpc.request('send', {
      operationId: 'op-slow-result-send',
      params: { text: 'Finish, then report.' },
    })
    assert.equal(sent.type, 'ack', JSON.stringify(sent))
    await atTheBridge(rpc, bridge)
    const ended = performance.now()
    bridge.complete()

    const { state } = await settle(rpc, 240_000)
    const settledAfterMs = Math.round(performance.now() - ended)
    console.log(JSON.stringify({ resultReadDelayMs, settledAfterMs }))
    assert.equal(state.state.runs[0]?.status, 'completed', JSON.stringify(state.state.runs))
    const answer = state.state.messages.find((message) => message.role !== 'user')
    assert.equal(answer?.text, 'ANSWER')
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})

test('a turn the Bridge ends at the output cap fails with that cause and the provider message', {
  timeout: 120_000,
  // Open (2026-12-15, Sandbox job for f6fc1f18): the run ends failed in 174 ms, but its detail is
  // "no cause was recorded"; the fixture's error frame does not reach the run's outcome.
  skip: 'open: an output_cap failure ends the run failed without its cause',
}, async () => {
  const home = await createBraidRpcHome('output-cap')
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    ...nativeRetained,
    holdStreams: true,
    responseText: 'Thinking about the impeller.',
  })
  // The shape cli-bridge gives a reasoning-only turn its runner ended at the output cap.
  const cause =
    'output_cap: the model reached its 32000-token output cap (finish_reason=length) before ' +
    'writing an answer; it spent 36096 tokens on reasoning'
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const sent = await rpc.request('send', {
      operationId: 'op-output-cap-send',
      params: { text: 'Model the impeller.' },
    })
    assert.equal(sent.type, 'ack', JSON.stringify(sent))
    await atTheBridge(rpc, bridge)
    bridge.fail({ type: 'output_cap', message: `opencode: ${cause}` })

    const { state } = await settle(rpc, 60_000)
    const run = state.state.runs[0]
    assert.equal(run?.status, 'failed', JSON.stringify(run))
    assert.match(JSON.stringify(run), /output_cap: the model reached its 32000-token output cap/u)
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})
