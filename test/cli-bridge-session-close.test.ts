/**
 * Deleting a conversation releases what the Bridge keeps for it, through the shipped entry:
 * `braid rpc` over one CLI Bridge connection. The Bridge is the runtime fixture; no model is
 * called.
 *
 * A native session holds one runner process, and one of the Bridge's executor slots, from its
 * first turn until it is closed. Nothing but its caller closes it, so a deleted conversation
 * that left its session open would hold a slot until the Bridge restarts. An archived
 * conversation can still be continued, so its session stays open.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import {
  type BraidRpcFullState,
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

const runners = [
  { harness: 'claude-code', model: 'claude-opus-5-5' },
  { harness: 'codex', model: 'gpt-5.5' },
] as const

interface ConversationState extends BraidRpcFullState {
  readonly state: BraidRpcFullState['state'] & { readonly conversationId: string }
}

const completedRuns = (state: BraidRpcFullState['state']): number =>
  state.runs.filter((run) => run.status === 'completed').length

async function acknowledged(
  rpc: BraidRpcProcess,
  command: string,
  operationId: string,
  params: Record<string, unknown>,
): Promise<void> {
  const reply = await rpc.request(command, { operationId, params })
  assert.equal(reply.type, 'ack', `${command}: ${JSON.stringify(reply)}`)
}

for (const { harness, model } of runners) {
  test(`deleting a ${harness} conversation closes its Bridge session; archiving it does not`, {
    timeout: 180_000,
  }, async () => {
    const home = await createBraidRpcHome(`session-close-${harness}`)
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
      const { conversationId } = (await rpc.full<ConversationState>()).state
      await acknowledged(rpc, 'send', 'op-close-send', { text: 'First turn.' })
      await rpc.until('the turn to complete', ({ state }) => completedRuns(state) === 1)
      const sessionId = bridge.sessions[0]?.id
      assert.equal(bridge.sessions.length, 1)
      assert.deepEqual(bridge.closedSessions, [])

      await acknowledged(rpc, 'archive_conversation', 'op-close-archive', {
        conversationId,
        archived: true,
      })
      assert.deepEqual(bridge.closedSessions, [], 'an archived conversation keeps its session')

      if (harness === 'codex') await rpc.eof()
      else await rpc.shutdown()
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      await acknowledged(rpc, 'archive_conversation', 'op-close-unarchive', {
        conversationId,
        archived: false,
      })
      await acknowledged(rpc, 'open_conversation', 'op-close-reopen', { conversationId })
      await acknowledged(rpc, 'send', 'op-close-followup', { text: 'Second turn.' })
      await rpc.until('the follow-up to complete', ({ state }) => completedRuns(state) === 2)
      assert.deepEqual(bridge.requests.map((request) => request.sessionId), [sessionId, sessionId])
      assert.equal(bridge.sessions.length, 1)
      assert.deepEqual(bridge.closedSessions, [])
      await acknowledged(rpc, 'delete_conversation', 'op-close-delete', { conversationId })
      assert.deepEqual(bridge.closedSessions, [sessionId])
      await rpc.shutdown()
    } finally {
      await rpc?.kill()
      await bridge.close()
      await home.remove()
    }
  })
}

test('a conversation deleted after a restart still closes its Bridge session', {
  timeout: 180_000,
}, async () => {
  const { harness, model } = runners[0]
  const home = await createBraidRpcHome('session-close-restart')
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
    const { conversationId } = (await rpc.full<ConversationState>()).state
    await acknowledged(rpc, 'send', 'op-close-restart-send', { text: 'First turn.' })
    await rpc.until('the turn to complete', ({ state }) => completedRuns(state) === 1)
    const sessionId = bridge.sessions[0]?.id
    const shutdownId = 'op-close-restart-shutdown'
    await rpc.shutdown('detach', shutdownId)

    // The new process holds no plan for the run; the close is rebuilt from the run's receipt.
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    assert.deepEqual(bridge.closedSessions, [])
    const conflict = await rpc.request('shutdown', { operationId: shutdownId, params: {} })
    assert.equal(conflict.type, 'error')
    assert.equal(conflict.code, 'OPERATION_CONFLICT')
    await acknowledged(rpc, 'delete_conversation', 'op-close-restart-delete', { conversationId })
    assert.deepEqual(bridge.closedSessions, [sessionId])
    await rpc.shutdown('detach', shutdownId)
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})

test('each RPC process cancels its own active turn at EOF on the same journal', {
  timeout: 180_000,
}, async () => {
  const { harness, model } = runners[0]
  const home = await createBraidRpcHome('session-eof')
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    holdStreams: true,
  })
  let rpc: BraidRpcProcess | undefined
  try {
    for (const iteration of [1, 2]) {
      rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
      await acknowledged(rpc, 'new_conversation', `op-eof-new-${iteration}`, {})
      await acknowledged(rpc, 'send', `op-eof-send-${iteration}`, { text: 'Wait here.' })
      await rpc.until('the retained turn to stream', ({ state }) =>
        state.runs.some(
          (run) => run.id === bridge.requests[iteration - 1]?.runId && run.controlRef !== undefined,
        ),
      )
      await rpc.eof()
      assert.deepEqual(
        bridge.cancellations.map(({ runId }) => runId),
        bridge.requests.map(({ runId }) => runId),
      )
    }
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})

test('an interrupted shutdown cannot replay as confirmed or change mode after restart', {
  timeout: 180_000,
}, async () => {
  const { harness, model } = runners[0]
  const home = await createBraidRpcHome('interrupted-shutdown')
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    holdStreams: true,
    cancellation: {
      beforeAcknowledgement: () => {
        requested.resolve()
        return release.promise
      },
    },
  })
  const options = { home, harness, model, endpoint: bridge.endpoint, bearer }
  const operationId = 'op-shutdown-interrupted'
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc(options)
    await acknowledged(rpc, 'send', 'op-interrupted-send', { text: 'Wait here.' })
    await rpc.until('the retained turn to stream', ({ state }) =>
      state.runs.some(
        (run) => run.id === bridge.requests[0]?.runId && run.controlRef !== undefined,
      ),
    )
    const interrupted = assert.rejects(
      rpc.request('shutdown', { operationId, params: { mode: 'cancel' } }),
      /exited before answering/u,
    )
    await requested.promise
    await rpc.kill()
    release.resolve()
    await interrupted

    rpc = await startBraidRpc(options)
    for (const [mode, code] of [
      ['cancel', 'SHUTDOWN_UNCONFIRMED'],
      ['detach', 'OPERATION_CONFLICT'],
    ]) {
      const reply = await rpc.request('shutdown', { operationId, params: { mode } })
      assert.equal(reply.type, 'error')
      assert.equal(reply.code, code)
    }
    bridge.complete()
    await rpc.shutdown()
  } finally {
    release.resolve()
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})
