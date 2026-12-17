import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openSqliteStorage } from '../src/adapters/storage/sqlite.js'
import { createBraidApplication } from '../src/app/composition.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import { FixedClock } from '../src/ports/clock.js'
import { credentialRef } from '../src/ports/credentials.js'
import { DEFAULT_RUN_CAPABILITIES, type ExecutionPort } from '../src/ports/execution.js'
import { FileCredentialStore } from './support/file-credentials.js'

const NOW = '2026-12-15T21:00:00.000Z'

async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition was not reached')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// Kept as a focused test: the process tests meet this window about once in 358 release candidates,
// and when they do, the reducer's refusal closes Braid. Here the run's own final event is ingested
// the moment the reconnect is journaled, so it always lands between the reconciliation's status
// read and its write, on the production SQLite journal.
test('a reconciliation whose run ended before its write applies writes nothing, and Braid keeps committing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-reconcile-race-'))
  const storage = await openSqliteStorage({
    path: join(root, 'braid.sqlite'),
    workspaceRoot: root,
    credentialStore: new FileCredentialStore(join(root, 'credentials')),
    databaseKeyRef: credentialRef('cred:v1:reconcile-race-test'),
  })
  let streaming = false
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let statusReads = 0
  const execution: ExecutionPort = {
    capabilities: () => ({
      ...DEFAULT_RUN_CAPABILITIES,
      controls: { ...DEFAULT_RUN_CAPABILITIES.controls, status: true },
    }),
    async *streamTurn(input): AsyncIterable<BraidRuntimeEvent> {
      streaming = true
      await Promise.race([
        released,
        new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve())),
      ])
    },
    // The provider still reports the run as running when Braid asks.
    status: async (input) => {
      statusReads += 1
      return { runId: input.runId, status: 'running' as const }
    },
  }
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution,
    journal: await StorageJournal.fromStorage(storage, new FixedClock(NOW)),
  })
  try {
    app.initialize('/workspace')
    await app.whenDurable()
    void app
      .send({ operationId: 'operation-reconcile-race', text: 'work' })
      .completion.catch(() => undefined)
    await waitFor(() => streaming)
    await app.whenDurable()
    const runId = app.state().runs[0]?.id
    assert.ok(runId)

    const kinds: string[] = []
    let ingestion: Promise<unknown> | undefined
    app.subscribe((state, envelope) => {
      if (!('runId' in envelope.event) || envelope.event.runId !== runId) return
      kinds.push(envelope.event.kind)
      if (envelope.event.kind !== 'run.reconnecting' || ingestion !== undefined) return
      const run = state.runs.find((candidate) => candidate.id === runId)
      // On the asynchronous journal the result resolves once the event is durable; the commit
      // itself is queued now, inside the reconnect's transition.
      ingestion = Promise.resolve(
        app.ingestRuntimeEvent({
          runId,
          eventId: 'final-during-reconciliation',
          sequence: (run?.lastProviderSequence ?? 0) + 1,
          receivedAt: NOW,
          event: {
            type: 'final',
            task: { id: runId, intent: 'reconciliation race' },
            status: 'completed',
            reason: 'completed',
            text: 'done',
            timestamp: NOW,
          } as never,
        }),
      )
    })

    await app.reconcileRun({ operationId: 'operation-reconcile-race-status', runId })
    await app.whenDurable()

    assert.equal(statusReads, 1)
    assert.deepEqual(
      await ingestion,
      { accepted: true, duplicate: false },
      'the final event was ingested behind the journaled reconnect',
    )
    assert.equal(app.storageFailure(), undefined, 'a stale reconciliation must not close Braid')
    assert.equal(app.state().runs[0]?.status, 'completed')
    assert.deepEqual(
      kinds.filter((kind) => kind === 'run.reconciled' || kind === 'run.finished'),
      ['run.finished'],
      `journal kinds ${JSON.stringify(kinds)}`,
    )

    // Braid still writes: a second turn is admitted after the race.
    void app
      .send({ operationId: 'operation-after-race', text: 'next' })
      .completion.catch(() => undefined)
    await waitFor(() => app.state().runs.length === 2)
    await app.whenDurable()
    assert.equal(app.storageFailure(), undefined)
  } finally {
    release()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
