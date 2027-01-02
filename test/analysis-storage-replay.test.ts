import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryEffectsStorage } from '../src/adapters/storage/memory-effects.js'
import { MemoryStorage } from '../src/adapters/storage/memory.js'
import { openSqliteStorage } from '../src/adapters/storage/sqlite.js'
import { createBraidApplication } from '../src/app/composition.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import { createRunId } from '../src/domain/ids.js'
import { FixedClock } from '../src/ports/clock.js'
import { credentialRef } from '../src/ports/credentials.js'
import { FileCredentialStore } from './support/file-credentials.js'
import { SessionCitingAnalyst } from './support/session-citing-analyst.js'

async function open(store: Parameters<typeof StorageJournal.fromStorage>[0]) {
  const clock = new FixedClock()
  return createBraidApplication({
    fixture: 'deterministic',
    journal: await StorageJournal.fromStorage(store, clock),
    clock,
    intelligence: {
      analyst: new SessionCitingAnalyst([
        { claim: 'The run echoed the request.', quote: 'Explain the result' },
      ]),
    },
  })
}

async function finishedRun(app: Awaited<ReturnType<typeof open>>) {
  app.initialize('/workspace')
  await app.whenDurable()
  const sent = app.send({ operationId: 'op-analysis-source', text: 'Explain the result' })
  await sent.completion
  return createRunId(sent.runId)
}

test('analysis.run recognizes explicit and generated operation IDs after reopening a store', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'braid-analysis-replay-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const memory = new MemoryStorage()
  const sqlite = () =>
    openSqliteStorage({
      path: join(root, 'braid.sqlite'),
      workspaceRoot: root,
      credentialStore: new FileCredentialStore(join(root, 'credentials')),
      databaseKeyRef: credentialRef('cred:v1:analysis-replay'),
    })
  for (const store of ['memory', 'SQLite'] as const) {
    await t.test(store, async (t) => {
      const openApp = async () => open(store === 'memory' ? memory : await sqlite())
      const first = await openApp()
      t.after(() => first.close())
      const runId = await finishedRun(first)
      const requested = {
        runId,
        operationId: 'op-named-analysis',
        question: 'Check password: 4821',
      }
      const unnamed = { runId, question: 'Compare password: 4821' }
      const namedAnalysis = await first.intelligence.analysis.run(requested)
      const unnamedAnalysis = await first.intelligence.analysis.run(unnamed)
      assert.equal(namedAnalysis.status, 'completed', namedAnalysis.analysis.error)
      assert.equal(unnamedAnalysis.status, 'completed', unnamedAnalysis.analysis.error)
      await first.whenDurable()

      if (store === 'SQLite') await first.close()
      const reopened = await openApp()
      t.after(() => reopened.close())
      for (const [request, previous] of [
        [requested, namedAnalysis],
        [unnamed, unnamedAnalysis],
      ] as const) {
        const repeat = await reopened.intelligence.analysis.run(request)
        assert.equal(repeat.replayed, true)
        assert.equal(repeat.analysis.id, previous.analysis.id)
      }
      await assert.rejects(
        reopened.intelligence.analysis.run({ ...requested, question: 'Check password: 4822' }),
        { code: 'ANALYSIS_OPERATION_CONFLICT' },
      )
      assert.equal(reopened.state().analyses.length, 2)
    })
  }
})

test('a keyless store can replay its legacy analyses without recording a new private identity', async (t) => {
  const store = new MemoryEffectsStorage()
  // A pre-keyed store used the public canonical request digest.
  Object.assign(store, {
    fingerprint: ({ request }: { request: unknown }) => canonicalDigest(request),
  })
  const legacy = await open(store)
  t.after(() => legacy.close())
  const runId = await finishedRun(legacy)
  const next = legacy.send({
    operationId: 'op-comparison-source',
    text: 'Explain the result again',
  })
  await next.completion
  const request = { runId, question: 'Check password: 4821' }
  const prior = await legacy.intelligence.analysis.run(request)
  assert.equal(prior.status, 'completed', prior.analysis.error)
  await legacy.whenDurable()

  Reflect.deleteProperty(store, 'fingerprint')
  const reopened = await open(store)
  t.after(() => reopened.close())
  const before = reopened.state()
  for (const input of [
    { runId },
    { runId, question: 'Check password: 4822' },
    { runId, operationId: 'op-keyless-analysis', question: 'Check password: 4822' },
  ]) {
    await assert.rejects(reopened.intelligence.analysis.run(input), {
      code: 'ANALYSIS_OPERATION_UNAVAILABLE',
      message:
        "This storage adapter has no stable fingerprint, so a new analysis can't be saved safely. Add fingerprint to the adapter.",
    })
  }
  assert.deepEqual(reopened.state().analyses, before.analyses)
  assert.deepEqual(reopened.state().operations, before.operations)
  assert.equal(reopened.state().sequence, before.sequence)

  const repeated = await reopened.intelligence.analysis.run(request)
  assert.equal(repeated.replayed, true)
  assert.equal(repeated.analysis.id, prior.analysis.id)

  const comparison = { baseline: { runId }, candidate: { runId: createRunId(next.runId) } }
  await reopened.intelligence.comparison.compareAndStore(comparison)
  assert.equal((await reopened.intelligence.comparison.compareAndStore(comparison)).replayed, true)
  const promotion = {
    analysis: repeated.analysis,
    selectedFindingIds: ['finding-1'],
    destinationConversationId: repeated.analysis.source.conversationId,
    destinationBranchId: repeated.analysis.source.branchId,
  }
  const attachment = await reopened.intelligence.promotion.promote(promotion)
  assert.equal((await reopened.intelligence.promotion.promote(promotion)).id, attachment.id)
})
