import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryEffectsStorage } from '../src/adapters/storage/memory-effects.js'
import { MemoryStorage } from '../src/adapters/storage/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createBraidApplication } from '../src/app/composition.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import { redactSensitiveText } from '../src/domain/redaction.js'
import type { BraidState } from '../src/domain/state.js'
import { FixedClock } from '../src/ports/clock.js'
import { DEFAULT_RUN_CAPABILITIES, type ExecutionPort } from '../src/ports/execution.js'
import { runRpc } from '../src/views/headless/rpc.js'

const keylessNotice = "Already cancelled. The reason can't be compared on this storage."

function notice(receipt: object): unknown {
  return 'notice' in receipt ? receipt.notice : undefined
}

test('a cancellation retry follows the fingerprint capability of its reopened store', async (t) => {
  for (const mode of ['keyed store', 'only journal keyed', 'no key'] as const) {
    await t.test(mode, async () => {
      const keyed = mode !== 'no key'
      // MemoryEffectsStorage implements the original effect port, which has no fingerprint.
      const store = keyed ? new MemoryStorage() : new MemoryEffectsStorage()
      const effects = mode === 'only journal keyed' ? new MemoryEffectsStorage() : store
      const clock = new FixedClock()
      let stops = 0
      const execution: ExecutionPort = {
        capabilities: () => DEFAULT_RUN_CAPABILITIES,
        async *streamTurn({ signal }) {
          yield { type: 'text_delta', text: 'Waiting.' }
          if (!signal.aborted)
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
        },
        async cancelRun({ operationId }) {
          stops++
          return { operationId, outcome: 'accepted' }
        },
      }
      const options = { fixture: 'deterministic' as const, execution, clock }
      const open = async () =>
        createBraidApplication({
          ...options,
          journal: await StorageJournal.fromStorage(store, clock),
          ...(mode === 'only journal keyed' ? { effectStorage: effects } : {}),
        })
      const fromSnapshot = (state: BraidState) => {
        const snapshotJournal = {
          initialState: () => state,
          all: () => [],
          append: () => assert.fail('replaying a settled control must not append'),
          envelope: () => assert.fail('replaying a settled control must not append'),
        }
        const restored = createBraidApplication({
          ...options,
          journal: snapshotJournal,
          effectStorage: store,
        })
        t.after(() => restored.close())
        return restored
      }
      const first = await open()
      t.after(() => first.close())
      first.initialize('/workspace')
      await first.whenDurable()
      const send = first.send({ operationId: 'op-send-to-stop', text: 'wait' })
      await send.admissionReady
      // The literal marker is also a valid reason, even though other inputs are masked to it.
      const reason = keyed ? 'password: 4821' : redactSensitiveText('password: 4821')
      const stop = { operationId: 'op-stop', runId: send.runId, reason }
      const changed = { ...stop, reason: 'password: 4822' }
      const receipt = await first.cancelRun(stop)
      assert.equal(receipt.acknowledgement.outcome, 'accepted')
      await receipt.completion
      await send.completion
      assert.equal(notice(receipt), undefined)
      assert.equal(notice(await first.cancelRun(stop)), undefined)
      const conflict = { code: 'OPERATION_CONFLICT' }
      await assert.rejects(first.cancelRun(changed), conflict)
      assert.throws(() => first.cancel(changed), conflict)

      // A second application gets a freshly opened journal and its own private operation ledger.
      const reopened = await open()
      t.after(() => reopened.close())
      const same = await reopened.cancelRun(stop)
      assert.equal(same.replayed, true)
      assert.equal(notice(same), keyed ? undefined : keylessNotice)
      const sameLegacy = reopened.cancel(stop)
      assert.equal(sameLegacy.replayed, true)
      assert.equal(notice(sameLegacy), keyed ? undefined : keylessNotice)
      if (keyed) {
        await assert.rejects(reopened.cancelRun(changed), conflict)
        assert.throws(() => reopened.cancel(changed), conflict)
      } else {
        // This store can retain only the masked public identity when the application goes away.
        const different = await reopened.cancelRun(changed)
        assert.equal(different.replayed, true)
        assert.equal(different.acknowledgement.outcome, 'accepted')
        assert.equal(notice(different), keylessNotice)
        assert.equal(notice(reopened.cancel(changed)), keylessNotice)
        await assert.rejects(reopened.cancelRun({ ...stop, reason: 'another task' }), conflict)
        assert.throws(() => reopened.cancel({ ...stop, reason: 'another task' }), conflict)

        const state = first.state()
        const beforeTheMarker = fromSnapshot({
          ...state,
          operations: state.operations.map((operation) => {
            const copy = { ...operation }
            Reflect.deleteProperty(copy, 'cancelReasonComparisonUnavailable')
            return copy
          }),
        })
        const historical = await beforeTheMarker.cancelRun(changed)
        assert.equal(historical.replayed, true)
        assert.equal(notice(historical), undefined)
        for (const outcome of ['rejected', 'unknown'] as const) {
          const restored = fromSnapshot({
            ...state,
            operations: state.operations.map((operation) =>
              operation.id === stop.operationId
                ? {
                    ...operation,
                    status: outcome === 'rejected' ? 'failed' : 'unknown',
                    result: { ...operation.result, outcome },
                  }
                : operation,
            ),
          })
          const replay = await restored.cancelRun(changed)
          assert.equal(replay.acknowledgement.outcome, outcome)
          const outcomeText =
            outcome === 'rejected'
              ? 'The cancellation was rejected.'
              : 'The cancellation outcome is unknown.'
          const expected = `${outcomeText} The reason can't be compared on this storage.`
          assert.equal(notice(replay), expected)
          assert.equal(notice(restored.cancel(changed)), expected)
        }

        const replies: { type: string; requestId?: string; notice?: string }[] = []
        const lines = [
          { requestId: 'init', command: 'initialize', params: { workspace: '/workspace' } },
          ...['cancel', 'cancel_run'].map((command) => ({
            requestId: command,
            command,
            operationId: stop.operationId,
            params: { runId: stop.runId, reason: changed.reason },
          })),
          { requestId: 'done', command: 'shutdown', operationId: 'op-shutdown' },
        ]
        async function* input() {
          for (const line of lines) yield `${JSON.stringify({ version: 1, ...line })}\n`
        }
        await runRpc(createApplicationUiController(reopened), input(), {
          write: (line) => {
            replies.push(JSON.parse(line))
            return true
          },
        })
        for (const command of ['cancel', 'cancel_run']) {
          const ack = replies.find((reply) => reply.type === 'ack' && reply.requestId === command)
          assert.equal(ack?.notice, keylessNotice)
        }
      }

      if (mode === 'keyed store') {
        // A state snapshot can cover the request event. Reopening then gets an empty journal tail.
        const restored = fromSnapshot(first.state())
        assert.equal((await restored.cancelRun(stop)).replayed, true)
        await assert.rejects(restored.cancelRun(changed), conflict)
      }
      assert.equal(stops, 1)
    })
  }
})
