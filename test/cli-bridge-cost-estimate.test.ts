/**
 * What a turn on a CLI Bridge connection cost, as `braid rpc` reports it. The Bridge is the
 * runtime fixture; no model is called.
 *
 * A runner signed in with a subscription names what its tokens would cost at list price. The
 * Bridge sends that amount beside `cost_known: false`, and the provider carries it as an
 * estimate. Braid read only a billed cost from a retained turn, so the run finished with no cost
 * at all, and the words that say a seat is not billed per token never had a number to stand by.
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

const ENDED = ['completed', 'failed', 'unknown']
const ESTIMATE_NOTE = 'estimate, not a bill; a subscription seat is not billed per token'

interface CostRun {
  readonly id: string
  readonly status: string
  readonly costStatus?: string
  readonly costUsd?: number
  readonly estimatedCostUsd?: number
  readonly costLabel?: string
  readonly costNote?: string
}

interface CostState extends BraidRpcFullState {
  readonly state: BraidRpcFullState['state'] & {
    readonly runs: readonly CostRun[]
    readonly sessionUsage?: {
      readonly cost?: {
        readonly label?: string
        readonly note?: string
        readonly shortNote?: string
      }
    }
  }
}

/** One turn through `braid rpc`; returns the state after the Bridge's answer settled the run. */
async function settledTurn(input: {
  readonly name: string
  readonly runner: (typeof runners)[number]
  readonly estimatedCostUsd?: number
}): Promise<CostState['state']> {
  const { harness, model } = input.runner
  const home = await createBraidRpcHome(input.name)
  const bearer = randomBytes(24).toString('hex')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    responseText: 'ANSWERED',
    ...(input.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: input.estimatedCostUsd }),
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const sent = await rpc.request('send', {
      operationId: 'op-cost-send',
      params: { text: 'Say one word.' },
    })
    assert.equal(sent.type, 'ack', JSON.stringify(sent))
    const settled = await rpc.until<CostState>(
      'the turn to end',
      ({ state }) => state.runs.length === 1 && ENDED.includes(state.runs[0]?.status ?? ''),
    )
    assert.equal(settled.state.runs[0]?.status, 'completed', JSON.stringify(settled.state.runs))
    await rpc.shutdown()
    return settled.state
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
}

for (const runner of runners) {
  test(`a ${runner.harness} turn whose Bridge names an estimate reports it as an estimate`, {
    timeout: 180_000,
  }, async () => {
    const state = await settledTurn({
      name: `cost-estimate-${runner.harness}`,
      runner,
      estimatedCostUsd: 0.4231,
    })
    const run = state.runs[0]
    assert.deepEqual(
      {
        status: run?.costStatus,
        spend: run?.costUsd,
        estimate: run?.estimatedCostUsd,
        label: run?.costLabel,
        note: run?.costNote,
      },
      {
        status: 'estimated',
        spend: undefined,
        estimate: 0.4231,
        label: '~$0.42 est.',
        note: ESTIMATE_NOTE,
      },
    )
    assert.deepEqual(state.sessionUsage?.cost, {
      label: '~$0.42 est.',
      note: ESTIMATE_NOTE,
      shortNote: 'not billed on a seat',
    })
  })
}

test('a turn whose Bridge names no price reports no cost and no estimate', {
  timeout: 180_000,
}, async () => {
  const state = await settledTurn({ name: 'cost-estimate-none', runner: runners[1] })
  const run = state.runs[0]
  assert.equal(run?.costUsd, undefined)
  assert.equal(run?.estimatedCostUsd, undefined)
  assert.equal(run?.costLabel, undefined)
  assert.equal(run?.costNote, undefined)
  assert.equal(state.sessionUsage?.cost, undefined)
})
