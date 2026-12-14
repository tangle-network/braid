/**
 * A plan turn reaches the runner in its own plan mode, through the shipped entry: `braid rpc`
 * over one CLI Bridge connection. The Bridge is the runtime fixture; no model is called.
 *
 * cli-bridge puts a retained turn's runner into plan mode when the turn's provider options say
 * `permissionMode: "plan"`, and sends the plan the runner submits as a `plan` interaction when
 * the turn admits that kind. Braid asked for the interaction on a plan turn and never for the
 * mode, so the runner worked in its ordinary mode and no plan arrived.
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

const ENDED = ['completed', 'failed', 'unknown']
const WITH_PLAN = ['permission', 'question', 'plan'] as const

/** One turn through `braid rpc`, in plan mode or not; returns the turn the Bridge received. */
async function turnBody(input: {
  readonly name: string
  readonly runner: (typeof runners)[number]
  readonly interactionKinds?: RuntimeBridgeServerOptions['interactionKinds']
  readonly planMode: boolean
}): Promise<Readonly<Record<string, unknown>>> {
  const { harness, model } = input.runner
  const home = await createBraidRpcHome(input.name)
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    ...(input.interactionKinds === undefined ? {} : { interactionKinds: input.interactionKinds }),
    responseText: 'ANSWERED',
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    if (input.planMode) {
      const override = await rpc.request('set_run_override', {
        operationId: 'op-plan-override',
        params: { mode: 'plan' },
      })
      assert.equal(override.type, 'ack', JSON.stringify(override))
    }
    const sent = await rpc.request('send', {
      operationId: 'op-plan-send',
      params: { text: 'Add a file named notes.txt.' },
    })
    assert.equal(sent.type, 'ack', JSON.stringify(sent))
    const settled = await rpc.until(
      'the turn to end',
      ({ state }: BraidRpcFullState) =>
        state.runs.length === 1 && ENDED.includes(state.runs[0]?.status ?? ''),
    )
    assert.equal(settled.state.runs[0]?.status, 'completed', JSON.stringify(settled.state.runs))
    assert.equal(bridge.requests.length, 1)
    await rpc.shutdown()
    return bridge.requests[0]?.body ?? {}
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
}

for (const runner of runners) {
  test(`a ${runner.harness} turn in plan mode asks the Bridge for the runner's plan mode`, {
    timeout: 180_000,
  }, async () => {
    const body = await turnBody({
      name: `plan-mode-${runner.harness}`,
      runner,
      interactionKinds: WITH_PLAN,
      planMode: true,
    })
    assert.deepEqual(body.provider_options, { permissionMode: 'plan' })
    assert.deepEqual(body.interactions, { permission: true, question: true, plan: true })
  })
}

test('an ordinary turn on the same route names no mode and admits no plan', {
  timeout: 180_000,
}, async () => {
  const body = await turnBody({
    name: 'plan-mode-ordinary',
    runner: runners[0],
    interactionKinds: WITH_PLAN,
    planMode: false,
  })
  assert.equal(body.provider_options, undefined)
  assert.deepEqual(body.interactions, { permission: true, question: true })
})

test('a plan turn on a route that advertises no plan interaction names no mode', {
  timeout: 180_000,
}, async () => {
  const body = await turnBody({
    name: 'plan-mode-unadvertised',
    runner: runners[0],
    planMode: true,
  })
  assert.equal(body.provider_options, undefined)
  assert.deepEqual(body.interactions, { permission: true })
})
