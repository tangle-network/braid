/**
 * Which profile runs after a restart, through the shipped entry: `braid rpc` over one CLI Bridge
 * connection. The Bridge is the runtime fixture; no model is called.
 *
 * Braid's journal keeps a profile with key-like text and metadata masked. After a restart Braid ran
 * a selected profile from that copy, so its agent worked from altered instructions.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import {
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

const harness = 'claude-code'
const model = 'claude-opus-5-5'

const reviewer = (instruction: string) => ({
  name: 'Reviewer',
  harness,
  model: { default: model },
  prompt: { instructions: [instruction] },
})
// The journal masks the text after "key:", as it does for a real key.
const first = reviewer('Write each finding as key: value.')
const changed = reviewer('Write each finding as key: value, then its file and line.')

test('after a restart a selected profile runs exactly from its file, or not at all', {
  timeout: 240_000,
}, async () => {
  const home = await createBraidRpcHome('selected-profile-restart')
  const bearer = randomBytes(24).toString('hex')
  const path = join(home.workspace, 'reviewer.json')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
    responseText: 'REVIEWED',
  })
  const start = () => startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
  const instructionsReceived = () => {
    const turn = bridge.requests.at(-1)
    const body = turn?.session?.body ?? turn?.body
    return (body?.agent_profile as typeof first | undefined)?.prompt?.instructions
  }
  let rpc: BraidRpcProcess | undefined
  const accepted = async (command: string, operationId: string, params: object) => {
    const reply = await rpc?.request(command, { operationId, params })
    assert.equal(reply?.type, 'ack', JSON.stringify(reply))
  }
  const completedRuns = (count: number) =>
    rpc?.until(`${count} completed runs`, ({ state }) => {
      const completed = state.runs.filter((run) => run.status === 'completed')
      return completed.length === count
    })
  try {
    rpc = await start()
    await accepted('save_profile', 'op-save', { ref: path, profile: first })
    await accepted('select_profile', 'op-select', { ref: path })
    await rpc.shutdown()

    rpc = await start()
    await accepted('send', 'op-send-kept', { text: 'Review the change.' })
    await completedRuns(1)
    assert.deepEqual(instructionsReceived(), first.prompt.instructions)
    await rpc.shutdown()

    // The file now holds another profile, so the selected one exists only as the masked copy.
    await writeFile(path, JSON.stringify(changed))
    rpc = await start()
    const refused = await rpc.request('send', {
      operationId: 'op-send-changed',
      params: { text: 'Review it again.' },
    })
    assert.equal(refused.type, 'error', JSON.stringify(refused))
    const reason = `Profile Reviewer cannot run: its saved copy has parts masked as possible secrets, and ${path} is missing or holds a different profile now. Put the file back, run /profile ${path} to use the file as it is now, or choose another from /profile list.`
    assert.equal(refused.message, reason)
    const { view } = await rpc.full()
    assert.deepEqual(view.capabilities['run.send'], {
      available: false,
      source: 'provider',
      reason,
    })
    assert.equal(bridge.requests.length, 1, 'the refused message reached the Bridge')

    await accepted('select_profile', 'op-select-changed', { ref: path })
    await accepted('new_conversation', 'op-new-conversation', {})
    await accepted('send', 'op-send-selected', { text: 'Review it again.' })
    await completedRuns(2)
    assert.deepEqual(instructionsReceived(), changed.prompt.instructions)
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})

test('saving a profile that the journal keeps masked never overwrites an edit made outside Braid', {
  timeout: 120_000,
}, async () => {
  const home = await createBraidRpcHome('masked-profile-save')
  const bearer = randomBytes(24).toString('hex')
  const path = join(home.workspace, 'reviewer.json')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
  })
  let rpc: BraidRpcProcess | undefined
  const profileCommand = async (command: string, operationId: string, profile?: typeof first) =>
    rpc?.request(command, {
      operationId,
      params: { ref: path, ...(profile === undefined ? {} : { profile }) },
    })
  const mine = reviewer('Write each finding as key: value, and nothing else.')
  try {
    rpc = await startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
    const saved = await profileCommand('save_profile', 'op-save', first)
    assert.equal(saved?.type, 'ack', JSON.stringify(saved))

    const edited = JSON.stringify(changed)
    await writeFile(path, edited)
    const refused = await profileCommand('save_profile', 'op-save-over-edit', mine)
    assert.equal(await readFile(path, 'utf8'), edited, 'the edit made outside Braid is lost')
    assert.ok(refused?.type === 'error', JSON.stringify(refused))
    assert.equal(refused.code, 'PROFILE_SOURCE_CHANGED')

    // Choosing the file as it is now is how the person says that the edit was seen.
    const chosen = await profileCommand('select_profile', 'op-select-edit')
    assert.equal(chosen?.type, 'ack', JSON.stringify(chosen))
    const replaced = await profileCommand('save_profile', 'op-save-after-select', mine)
    assert.equal(replaced?.type, 'ack', JSON.stringify(replaced))
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), mine)
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})

test('a profile that the journal keeps masked can be saved again and again without choosing it', {
  timeout: 120_000,
}, async () => {
  const home = await createBraidRpcHome('masked-profile-saves')
  const bearer = randomBytes(24).toString('hex')
  const path = join(home.workspace, 'reviewer.json')
  const bridge = await startRuntimeBridgeServer({
    expectedBearer: bearer,
    advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
    nativeRetainedBackends: [harness],
  })
  const start = () => startBraidRpc({ home, harness, model, endpoint: bridge.endpoint, bearer })
  let rpc: BraidRpcProcess | undefined
  const save = async (operationId: string, profile: typeof first) => {
    const saved = await rpc?.request('save_profile', {
      operationId,
      params: { ref: path, profile },
    })
    assert.equal(saved?.type, 'ack', JSON.stringify(saved))
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), profile)
  }
  try {
    rpc = await start()
    await save('op-save-first', first)
    await save('op-save-second', changed)
    await rpc.shutdown()

    // The same after a restart, when Braid knows its own last save from the journal alone.
    rpc = await start()
    await save('op-save-third', first)
    await rpc.shutdown()
  } finally {
    await rpc?.kill()
    await bridge.close()
    await home.remove()
  }
})
