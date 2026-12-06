import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { RuntimeStreamEvent } from '@tangle-network/agent-runtime'
import { openSqliteStorage } from '../src/adapters/storage/sqlite.js'
import { createBraidApplication } from '../src/app/composition.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import { journalProviderIdentity } from '../src/app/storage-journal-support.js'
import { createRunId } from '../src/domain/ids.js'
import { redactBraidEvent } from '../src/domain/redaction.js'
import { FixedClock } from '../src/ports/clock.js'
import { credentialRef } from '../src/ports/credentials.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { FileCredentialStore } from './support/file-credentials.js'

const require = createRequire(import.meta.url)
const sqliteAvailable = (() => {
  try {
    require('better-sqlite3-multiple-ciphers')
    return true
  } catch {
    return false
  }
})()

// The shape that ended five fleet lanes with exit 75 (run_f787cf9f, 2026-12-04, reproduced on a
// copy of its store): a long Claude Code turn's `final` whose text, 66,148 bytes of JSON, filled
// redactBraidEvent's 64 KiB budget. Every string after finalText (error, reason,
// provider.eventId, provider.receivedAt) came out as '', and storage refused the empty identity.
const FINAL_TEXT = Array.from(
  { length: 1_500 },
  (_, index) => `Line ${String(index).padStart(4, '0')}: the turn's report continues here.`,
)
  .join('\n')
  .slice(0, 66_148)
const PROVIDER_EVENT_ID = '4307:2'
const RECEIVED_AT = '2026-11-23T09:43:13.753Z'

async function openFileStorage(root: string) {
  return openSqliteStorage({
    path: join(root, 'braid.sqlite'),
    workspaceRoot: root,
    credentialStore: new FileCredentialStore(join(root, 'credentials')),
    databaseKeyRef: credentialRef('cred:v1:database-file-test'),
  })
}

test('redaction keeps provider identity and short fields after a budget-filling final text', () => {
  assert.ok(FINAL_TEXT.length > 64 * 1024)
  const redacted = redactBraidEvent({
    kind: 'run.finished',
    runId: 'run-7ea692b3-ebf8-44c4-9d43-1f0a2b3c4d5e',
    status: 'failed',
    finalText: FINAL_TEXT,
    usage: { inputTokens: 1, outputTokens: 2 },
    error: 'RUNTIME_FINAL_ERROR',
    reason: 'the runner ended the turn',
    provider: { eventId: PROVIDER_EVENT_ID, providerSequence: 4307, receivedAt: RECEIVED_AT },
  })
  assert.deepEqual(redacted.provider, {
    eventId: PROVIDER_EVENT_ID,
    providerSequence: 4307,
    receivedAt: RECEIVED_AT,
  })
  assert.equal(redacted.error, 'RUNTIME_FINAL_ERROR')
  assert.equal(redacted.reason, 'the runner ended the turn')
  assert.ok(redacted.finalText.endsWith('… [truncated]'))
  assert.deepEqual(Object.keys(redacted), [
    'kind',
    'runId',
    'status',
    'finalText',
    'usage',
    'error',
    'reason',
    'provider',
  ])
})

test('a final whose text fills the redaction budget finishes the run instead of latching storage', async () => {
  assert.ok(sqliteAvailable, 'better-sqlite3-multiple-ciphers is required')
  const root = await mkdtemp(join(tmpdir(), 'braid-final-identity-'))
  const clock = new FixedClock('2026-11-23T09:43:13.000Z')
  let release: (() => void) | undefined
  const execution: ExecutionPort = {
    async *streamTurn(): AsyncIterable<RuntimeStreamEvent> {
      await new Promise<void>((resolve) => {
        release = resolve
      })
    },
  }
  const app = createBraidApplication({
    fixture: 'deterministic',
    execution,
    journal: await StorageJournal.fromStorage(await openFileStorage(root), clock),
  })
  app.initialize('/workspace')
  await app.whenDurable()
  const receipt = app.send({ operationId: 'operation-long-final', text: 'write the report' })
  await receipt.admissionReady
  await new Promise<void>((resolve) => setImmediate(resolve))
  const runId = receipt.runId

  const result = await app.ingestRuntimeEvent({
    runId,
    eventId: PROVIDER_EVENT_ID,
    sequence: 1,
    receivedAt: RECEIVED_AT,
    event: { type: 'final', status: 'completed', text: FINAL_TEXT } as never,
  })
  assert.deepEqual(result, { accepted: true, duplicate: false })
  await app.whenDurable()
  assert.equal(app.storageFailure(), undefined)
  assert.equal(app.state().runs.find((run) => run.id === runId)?.status, 'completed')
  release?.()
  await receipt.completion.catch(() => undefined)
  await app.close()

  const storage = await openFileStorage(root)
  const events = await storage.events({ runId: createRunId(runId) })
  await storage.close()
  const finished = events.filter((event) => event.kind === 'run.finished')
  assert.equal(finished.length, 1)
  assert.equal(finished[0]?.providerEventId, PROVIDER_EVENT_ID)
  assert.equal(finished[0]?.receivedAt, RECEIVED_AT)
})

test('the journal stores a bounded, replay-stable form of an unusable provider identity', () => {
  const multiLine = `frame-9607:${'x'.repeat(5_000)}\nsecond line`
  const first = journalProviderIdentity({ eventId: multiLine, receivedAt: RECEIVED_AT })
  const replayed = journalProviderIdentity({ eventId: multiLine, receivedAt: RECEIVED_AT })
  assert.deepEqual(first, replayed)
  assert.match(first.providerEventId ?? '', /^frame-9607:x{53}~sha256:[0-9a-f]{64}$/u)
  assert.equal(first.receivedAt, RECEIVED_AT)
  assert.notEqual(
    journalProviderIdentity({ eventId: `${multiLine}!` }).providerEventId,
    first.providerEventId,
  )
  assert.deepEqual(journalProviderIdentity({ eventId: '', receivedAt: '' }), {})
  assert.deepEqual(journalProviderIdentity({ eventId: PROVIDER_EVENT_ID }), {
    providerEventId: PROVIDER_EVENT_ID,
  })
})
