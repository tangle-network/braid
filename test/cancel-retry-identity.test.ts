import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createDurableBraidApplication, DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import { redactSensitiveText } from '../src/domain/redaction.js'
import { DEFAULT_RUN_CAPABILITIES, type ExecutionPort } from '../src/ports/execution.js'

test('a stop replays only its own reason, including after reopening its store', {
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-cancel-retry-'))
  const original = 'password: 4821'
  const changed = 'password: 4822'
  assert.equal(redactSensitiveText(original), redactSensitiveText(changed))
  const reasons: (string | undefined)[] = []
  const execution: ExecutionPort = {
    capabilities: () => DEFAULT_RUN_CAPABILITIES,
    async *streamTurn({ signal }) {
      yield { type: 'text_delta', text: 'Waiting for the operator.' }
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
    },
    async cancelRun({ operationId, reason }) {
      reasons.push(reason)
      return { operationId, outcome: 'accepted' }
    },
  }
  const options = {
    path: join(root, 'braid.sqlite'),
    workspaceRoot: root,
    credentialStore: new MemoryCredentialStore(),
    profile: DETERMINISTIC_PROFILE,
    execution,
  }
  let opened = await createDurableBraidApplication(options)
  try {
    opened.app.initialize(root)
    await opened.app.whenDurable()
    const send = opened.app.send({ operationId: 'op-send-before-stop', text: 'wait' })
    await send.admissionReady
    const stop = { operationId: 'op-stop-with-reason', runId: send.runId, reason: original }
    const first = await opened.app.cancelRun(stop)
    assert.equal(first.acknowledgement.outcome, 'accepted')
    await first.completion
    await send.completion

    const checkRepeat = async () => {
      assert.equal((await opened.app.cancelRun(stop)).replayed, true)
      assert.equal(opened.app.cancel(stop).replayed, true)
      const different = { ...stop, reason: changed }
      await assert.rejects(opened.app.cancelRun(different), { code: 'OPERATION_CONFLICT' })
      assert.throws(() => opened.app.cancel(different), { code: 'OPERATION_CONFLICT' })
      assert.deepEqual(reasons, [original])
      assert.ok(!JSON.stringify(opened.app.events()).includes(original))
    }
    await checkRepeat()
    await opened.app.close()
    opened = await createDurableBraidApplication(options)
    await checkRepeat()
  } finally {
    await opened.app.close()
    await rm(root, { recursive: true, force: true })
  }
})
