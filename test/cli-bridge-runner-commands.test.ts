/**
 * The slash commands a runner advertises reach Braid's state through the shipped entry:
 * `braid rpc` over one CLI Bridge connection. The Bridge is the runtime fixture; no model is
 * called.
 *
 * cli-bridge lists a native session's commands at `GET /v1/sessions/:id/commands`, and the CLI
 * Bridge provider reads that route in `provider.runnerCommands`. Braid shows exactly that list,
 * without the names a client could not send back as `/name`, and shows none when the Bridge
 * cannot list.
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
import {
  type RuntimeBridgeServerOptions,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

const runners = [
  { harness: 'claude-code', model: 'claude-opus-5-5' },
  { harness: 'codex', model: 'gpt-5.5' },
] as const

const ADVERTISED = [
  {
    name: 'review-pr',
    description: 'Review a pull request',
    argumentHint: '<number>',
    source: 'user',
  },
  { name: 'compact', aliases: ['c'] },
  // Braid cannot send these back as `/name`, so it must not list them.
  { name: 'has space' },
  { name: '/slashed' },
] as const

interface CommandState extends BraidRpcFullState {
  readonly state: BraidRpcFullState['state'] & {
    readonly runnerCommands?: ReadonlyArray<Readonly<Record<string, unknown>>>
    readonly runnerCommandsUnavailableReason?: string
  }
}

/** One completed turn through `braid rpc`; returns the commands Braid then lists. */
async function listedAfterOneTurn(input: {
  readonly name: string
  readonly runner: (typeof runners)[number]
  readonly runnerCommands?: RuntimeBridgeServerOptions['runnerCommands']
  readonly runnerCommandsSupported?: boolean
}): Promise<ReadonlyArray<Readonly<Record<string, unknown>>>> {
  const { harness, model } = input.runner
  const home = await createBraidRpcHome(input.name)
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    ...(input.runnerCommands === undefined ? {} : { runnerCommands: input.runnerCommands }),
    ...(input.runnerCommandsSupported === undefined
      ? {}
      : { runnerCommandsSupported: input.runnerCommandsSupported }),
    responseText: 'ANSWERED',
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const before = await rpc.full<CommandState>()
    assert.deepEqual(before.state.runnerCommands ?? [], [], 'no list before the runner started')
    const sent = await rpc.request('send', {
      operationId: 'op-commands-send',
      params: { text: 'Hello.' },
    })
    assert.equal(sent.type, 'ack', JSON.stringify(sent))
    await rpc.until(
      'the turn to complete',
      ({ state }) => state.runs.length === 1 && state.runs[0]?.status === 'completed',
    )
    // Braid reads the list when the run ends; an empty answer leaves the state as it was.
    const expected =
      input.runnerCommands === undefined || input.runnerCommandsSupported === false ? 0 : 2
    const listed = await rpc.until<CommandState>(
      'the command list to settle',
      ({ state }) => (state.runnerCommands?.length ?? 0) === expected,
    )
    if (input.runnerCommandsSupported === false) {
      assert.equal(
        listed.state.runnerCommandsUnavailableReason,
        'This runner does not list commands for this session.',
      )
    }
    await rpc.shutdown()
    return listed.state.runnerCommands ?? []
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
}

for (const runner of runners) {
  test(`braid rpc lists the commands a ${runner.harness} session advertises`, {
    timeout: 180_000,
  }, async () => {
    const listed = await listedAfterOneTurn({
      name: `runner-commands-${runner.harness}`,
      runner,
      runnerCommands: ADVERTISED,
    })
    assert.deepEqual(listed, [
      {
        name: 'review-pr',
        description: 'Review a pull request',
        argumentHint: '<number>',
        source: 'user',
      },
      { name: 'compact' },
    ])
  })
}

test('a Bridge that cannot list a session leaves Braid with no runner command', {
  timeout: 180_000,
}, async () => {
  const listed = await listedAfterOneTurn({ name: 'runner-commands-none', runner: runners[0] })
  assert.deepEqual(listed, [])
})

test('a runner that declares command discovery unavailable explains it in RPC state', {
  timeout: 180_000,
}, async () => {
  const listed = await listedAfterOneTurn({
    name: 'runner-commands-disabled',
    runner: runners[0],
    runnerCommands: ADVERTISED,
    runnerCommandsSupported: false,
  })
  assert.deepEqual(listed, [])
})
