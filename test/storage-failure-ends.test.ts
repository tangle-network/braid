/**
 * Three fleet lanes froze on a latched store on 2026-11-29: each Braid stayed alive, read-only,
 * still showing a run working, and the record said only "Journal event contains an identifier
 * from the wrong domain". A refusal now names its field and keeps its cause, and a lane's Braid
 * (`BRAID_EXIT_ON_STORAGE_FAILURE=1`) ends rather than stay latched.
 *
 * | Case | Expected |
 * |---|---|
 * | a journal event whose cursor holds whitespace | `Journal event cursor is invalid: Invalid replay cursor`, the cause kept |
 * | its diagnostic | the cause chain, and no frame keeps an absolute path or a mangled `node:internal` frame |
 * | a real encrypted store latched by a refused event, with the variable | the interface is stopped once and the line names the refusal |
 * | the same latch without it | nothing stops; a person's session keeps the read-only view |
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { assertJournalEventInput } from '../src/adapters/storage/storage-validation.js'
import { createDurableBraidApplication, DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import { describeStorageFailure } from '../src/app/storage-failure-diagnostic.js'
import { EXIT_STORAGE_FAILURE, watchStorageFailure } from '../src/bin/storage-failure-exit.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { SequenceIds } from '../src/ports/ids.js'
import type { JournalEvent } from '../src/ports/storage.js'
import { interactionResponseRunCapabilities } from './support/run-capabilities.js'

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function refusedEventProvider(held: Promise<void>): ExecutionPort {
  return {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {
      yield { type: 'text_delta', text: 'Invented reply before the refused event.' }
      yield { type: 'interaction.cancel', id: 'interaction-never-requested', reason: 'resolved' }
      await held
    },
  }
}

test('a refused journal event names its field and keeps its cause', () => {
  const event = {
    workspaceId: 'workspace-invented',
    conversationId: 'conversation-invented',
    runId: 'run-invented',
    eventId: 'event-invented',
    sequence: 1,
    kind: 'run.part.updated',
    payload: {},
    occurredAt: '2026-11-29T20:34:30.544Z',
    cursor: '3147 0',
  } as unknown as JournalEvent
  let refusal: unknown
  try {
    assertJournalEventInput(event)
  } catch (error) {
    refusal = error
  }
  assert.ok(refusal instanceof Error, 'the event is refused')
  assert.equal(refusal.message, 'Journal event cursor is invalid: Invalid replay cursor')

  const diagnostic = describeStorageFailure(refusal, '2026-11-29T20:34:31.000Z')
  assert.equal(diagnostic.message, 'Journal event cursor is invalid: Invalid replay cursor')
  assert.deepEqual(diagnostic.causes, [{ name: 'TypeError', message: 'Invalid replay cursor' }])
  for (const frame of diagnostic.frames) {
    assert.doesNotMatch(frame, /(?:^|[\s(])(?:file:\/\/)?\//u, frame)
    assert.doesNotMatch(frame, /node:internal[^/]/u, frame)
  }
})

test("a lane's latched store ends its interface; a person's session keeps the read-only view", async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-storage-exit-'))
  const workspace = join(root, 'workspace')
  const keyPath = join(root, 'database.key')
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    await mkdir(workspace)
    await writeFile(keyPath, randomBytes(32), { mode: 0o600 })
    const opened = await createDurableBraidApplication({
      path: join(root, 'braid.sqlite'),
      storageRoot: root,
      workspaceRoot: workspace,
      databaseKeySource: { type: 'file' as const, path: keyPath, workspaceRoot: workspace },
      credentialStore: new MemoryCredentialStore(),
      profile: DETERMINISTIC_PROFILE,
      ids: new SequenceIds(),
      execution: refusedEventProvider(held),
    })
    try {
      const { app } = opened
      app.initialize(workspace)
      await app.whenDurable()
      let laneStops = 0
      let personStops = 0
      const lane = watchStorageFailure(app, () => laneStops++, {
        BRAID_EXIT_ON_STORAGE_FAILURE: '1',
      })
      const person = watchStorageFailure(app, () => personStops++, {})
      const send = app.send({ operationId: 'operation-refused-event', text: 'ask' })
      await waitUntil(() => app.storageFailure() !== undefined, 'the latched failure')

      assert.equal(laneStops, 1)
      assert.equal(lane.failed(), true)
      assert.equal(EXIT_STORAGE_FAILURE, 75)
      assert.match(lane.line(), /^braid: storage failure: .+; exiting 75\n$/u)
      assert.match(lane.line(), /Interaction interaction-[0-9a-f]+ is unknown/u)
      assert.equal(personStops, 0)
      assert.equal(person.failed(), false)
      lane.dispose()
      person.dispose()
      release()
      await Promise.race([
        send.completion.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ])
    } finally {
      release()
      await opened.storage.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
