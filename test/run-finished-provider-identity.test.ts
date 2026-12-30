import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { StreamEvent } from '@tangle-network/agent-interface'
import type { RuntimeStreamEvent } from '@tangle-network/agent-runtime'
import { openSqliteStorage } from '../src/adapters/storage/sqlite.js'
import { createBraidApplication } from '../src/app/composition.js'
import { StorageJournal } from '../src/app/storage-journal.js'
import { journalProviderIdentity } from '../src/app/storage-journal-support.js'
import type { BraidEvent } from '../src/domain/events.js'
import { createRunId } from '../src/domain/ids.js'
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
const PROVIDER_EVENT_ID = '4307:final'
const RECEIVED_AT = '2026-11-23T09:43:13.753Z'

async function openFileStorage(root: string) {
  return openSqliteStorage({
    path: join(root, 'braid.sqlite'),
    workspaceRoot: root,
    credentialStore: new FileCredentialStore(join(root, 'credentials')),
    databaseKeyRef: credentialRef('cred:v1:database-file-test'),
  })
}

// A failed build prints its whole log. The tool call's arguments and output alone reach the event's
// budget, and its error, its source event and the replay cursor are written after them.
const LONG_LOG = `pnpm build\n${'compiling a module '.repeat(6_000)}\nthe last line names the failing file`
const PARTS = [
  {
    id: 'text-1',
    type: 'text',
    text: FINAL_TEXT,
  },
  {
    id: 'tool-1',
    type: 'tool',
    tool: 'bash',
    callID: 'call-1',
    state: {
      status: 'error',
      input: { command: 'pnpm build', script: 'build the next module; '.repeat(5_000) },
      error: LONG_LOG,
      output: LONG_LOG,
    },
  },
] as const

test('text past an event budget leaves the identity, cursor and error beside it whole', async () => {
  assert.ok(sqliteAvailable, 'better-sqlite3-multiple-ciphers is required')
  assert.ok(FINAL_TEXT.length > 64 * 1024)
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

  for (const [index, part] of PARTS.entries()) {
    const sequence = index + 1
    const result = await app.ingestRuntimeEvent({
      runId,
      eventId: `4307:${sequence}`,
      sequence,
      cursor: `cursor-${sequence}`,
      receivedAt: RECEIVED_AT,
      event: {
        type: 'message.part.updated',
        part: { ...part, sessionID: 'session-1', messageID: 'message-1' },
      } as unknown as StreamEvent,
    })
    assert.deepEqual(result, { accepted: true, duplicate: false })
  }
  // Deltas that arrive in a burst are merged into one event.
  const burst = await app.ingestRuntimeEvent({
    runId,
    eventId: '4307:burst',
    sequence: PARTS.length + 1,
    cursor: 'cursor-burst',
    receivedAt: RECEIVED_AT,
    event: { type: 'text_delta', text: FINAL_TEXT.repeat(2) },
  })
  assert.deepEqual(burst, { accepted: true, duplicate: false })
  const result = await app.ingestRuntimeEvent({
    runId,
    eventId: PROVIDER_EVENT_ID,
    sequence: PARTS.length + 2,
    cursor: 'cursor-final',
    receivedAt: RECEIVED_AT,
    event: {
      type: 'final',
      status: 'failed',
      text: FINAL_TEXT,
      reason: 'the build failed',
    } as never,
  })
  assert.deepEqual(result, { accepted: true, duplicate: false })
  await app.whenDurable()
  assert.equal(app.storageFailure(), undefined)
  assert.equal(app.state().runs.find((run) => run.id === runId)?.status, 'failed')
  release?.()
  await receipt.completion.catch(() => undefined)
  await app.close()

  const storage = await openFileStorage(root)
  const events = await storage.events({ runId: createRunId(runId) })
  await storage.close()
  const stored = events.flatMap((event) => {
    const payload = event.payload as unknown as { readonly __braidEvent?: BraidEvent } | null
    return payload?.__braidEvent === undefined ? [] : [payload.__braidEvent]
  })
  const parts = stored.flatMap((event) => (event.kind === 'run.part.updated' ? [event.part] : []))
  assert.deepEqual(
    parts.map((part) => part.source),
    PARTS.map((_, index) => ({
      eventId: `4307:${index + 1}`,
      sequence: index + 1,
      cursor: `cursor-${index + 1}`,
    })),
  )
  const failed = parts.at(-1)
  assert.equal(failed?.status, 'failed')
  assert.match(failed?.error ?? '', /^pnpm build (?:compiling a module )+.*…$/u)
  assert.match(String(failed?.result), /^pnpm build\n(?:compiling a module )+.*… \[truncated\]$/u)
  assert.ok(Buffer.byteLength(JSON.stringify(failed)) <= 65 * 1024)

  const merged = stored.find((event) => event.kind === 'run.text.delta')
  assert.equal(merged?.provider?.cursor, 'cursor-burst')
  // The sanitizer holds the last characters back, in case a credential starts there.
  assert.ok((merged?.text.length ?? 0) > 120 * 1024, String(merged?.text.length))

  const finished = events.filter((event) => event.kind === 'run.finished')
  assert.equal(finished.length, 1)
  assert.equal(finished[0]?.providerEventId, PROVIDER_EVENT_ID)
  assert.equal(finished[0]?.receivedAt, RECEIVED_AT)
  const final = stored.find((event) => event.kind === 'run.finished')
  assert.equal(final?.provider?.cursor, 'cursor-final')
  assert.equal(final?.finalText, FINAL_TEXT)
  assert.match(final?.reason ?? '', /the build failed/u)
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
