import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { canonicalAgentProfileDigest, type AgentProfile } from '@tangle-network/agent-interface'
import {
  createBraidRpcHome,
  startBraidRpc,
  type BraidRpcProcess,
} from './support/braid-rpc-process.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

test('RPC grants executable profile contents only for the digest the user reviewed', {
  timeout: 120_000,
}, async () => {
  const home = await createBraidRpcHome('profile-review')
  const harness = 'claude-code',
    model = 'claude-opus-5-5',
    bearer = 'scripted-profile-review'
  const profile = {
    name: 'rpc-proof',
    harness,
    model: { default: model },
    mcp: { inventory: { transport: 'stdio', command: 'true', args: [] } },
    hooks: { stop: [{ command: 'true' }] },
  } satisfies AgentProfile
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: harness + '/' + model, backend: harness }],
    nativeRetainedBackends: [harness],
    responseText: 'ANSWERED',
  })
  let rpc: BraidRpcProcess | undefined
  try {
    rpc = await startBraidRpc({ home, harness, model, profile, endpoint: bridge.endpoint, bearer })
    const capability = (await rpc.full()).view.capabilities['run.send']
    assert.equal(capability?.available, false)
    assert.match(capability?.reason ?? '', /inventory/)
    const before = await rpc.request('send', {
      operationId: 'op-turn-before-trust',
      params: { text: 'Hello' },
    })
    assert.match(JSON.stringify(before), /inventory/)
    assert.match(JSON.stringify(before), /hooks\.stop/)
    assert.equal(bridge.sessions.length, 0)
    const wrong = await rpc.request('trust_profile', {
      operationId: 'op-wrong-review',
      params: { digest: 'sha256:' + '0'.repeat(64) },
    })
    assert.equal(wrong.type, 'error')
    const file = join(home.root, 'run', 'profile.json')
    const edited = { ...profile, hooks: { stop: [{ command: 'true changed' }] } }
    await writeFile(file, JSON.stringify(edited))
    const stale = await rpc.request('trust_profile', {
      operationId: 'op-changed-during-review',
      params: { digest: canonicalAgentProfileDigest(profile) },
    })
    assert.equal(stale.type, 'error')
    assert.equal(bridge.sessions.length, 0)
    await writeFile(file, JSON.stringify(profile))
    const noOperation = await rpc.request('trust_profile', {
      params: { digest: canonicalAgentProfileDigest(profile) },
    })
    assert.equal(noOperation.type, 'error')
    assert.match(JSON.stringify(noOperation), /OPERATION_ID_REQUIRED/)
    const accepted = await rpc.request('trust_profile', {
      operationId: 'op-confirmed-review',
      params: { digest: canonicalAgentProfileDigest(profile) },
    })
    assert.equal(accepted.type, 'ack', JSON.stringify(accepted))
    const sent = await rpc.request('send', {
      operationId: 'op-turn-after-trust',
      params: { text: 'Hello' },
    })
    assert.equal(sent.type, 'ack', JSON.stringify(sent))
    await rpc.until('completed approved turn', (state) =>
      state.state.runs.some((run) => run.status === 'completed'),
    )
    const request = bridge.sessions[0]
    assert.ok(request)
    assert.deepEqual(
      (request.body as { agent_profile: AgentProfile }).agent_profile.hooks,
      profile.hooks,
    )
    assert.deepEqual(
      (request.body as { agent_profile: AgentProfile }).agent_profile.mcp,
      profile.mcp,
    )
    await rpc.shutdown('detach')
    rpc = await startBraidRpc({
      home,
      harness,
      model,
      profile,
      inlineProfile: true,
      endpoint: bridge.endpoint,
      bearer,
    })
    const replay = await rpc.request('trust_profile', {
      operationId: 'op-confirmed-review',
      params: { digest: canonicalAgentProfileDigest(profile) },
    })
    assert.equal(replay.type, 'ack', JSON.stringify(replay))
    assert.equal(replay.replayed, true)
    const fresh = await rpc.request('new_conversation', {
      operationId: 'op-fresh-approved-chat',
      params: { title: 'Saved approval' },
    })
    assert.equal(fresh.type, 'ack', JSON.stringify(fresh))
    const again = await rpc.request('send', {
      operationId: 'op-saved-review-turn',
      params: { text: 'Hello again' },
    })
    assert.equal(again.type, 'ack', JSON.stringify(again))
    await rpc.until(
      'completed turn with saved approval',
      (state) => state.state.runs.filter((run) => run.status === 'completed').length >= 2,
    )
    const override = await rpc.request('set_run_override', {
      operationId: 'op-change-effort',
      params: { effort: 'high' },
    })
    assert.equal(override.type, 'ack', JSON.stringify(override))
    const catalog = await rpc.request('list_profiles', { params: {} })
    assert.equal(catalog.type, 'ack', JSON.stringify(catalog))
    const effective = (
      catalog.result as { profiles: Array<{ digest: string; source: { reference: string } }> }
    ).profiles.find((item) => item.source.reference === 'braid:effective-run-profile')
    assert.ok(effective)
    assert.notEqual(effective.digest, canonicalAgentProfileDigest(profile))
    const conflict = await rpc.request('trust_profile', {
      operationId: 'op-confirmed-review',
      params: { digest: effective.digest },
    })
    assert.equal(conflict.type, 'error')
    assert.equal(conflict.code, 'OPERATION_ID_CONFLICT')
    const approvedOverride = await rpc.request('trust_profile', {
      operationId: 'op-approve-effort',
      params: { digest: effective.digest },
    })
    assert.equal(approvedOverride.type, 'ack', JSON.stringify(approvedOverride))
    await rpc.shutdown()
    rpc = await startBraidRpc({
      home,
      harness,
      model,
      profile: edited,
      inlineProfile: true,
      endpoint: bridge.endpoint,
      bearer,
    })
    const old = await rpc.request('trust_profile', {
      operationId: 'op-stale-review',
      params: { digest: canonicalAgentProfileDigest(profile) },
    })
    assert.equal(old.type, 'error')
    const refused = await rpc.request('send', {
      operationId: 'op-changed-profile-turn',
      params: { text: 'Hello' },
    })
    assert.match(JSON.stringify(refused), /hooks\.stop/)
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})
