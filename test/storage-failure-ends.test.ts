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
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 30_000) {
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
      const effects: string[] = []
      const host = {
        setExitCode: (code: number) => effects.push(`exit code ${code}`),
        ignoreRejections: () => effects.push('ignore rejections'),
        exitAfter: (code: number, ms: number) => effects.push(`exit ${code} after ${ms} ms`),
      }
      const lane = watchStorageFailure(
        app,
        () => laneStops++,
        { BRAID_EXIT_ON_STORAGE_FAILURE: '1' },
        host,
      )
      const personEffects: string[] = []
      const person = watchStorageFailure(
        app,
        () => personStops++,
        {},
        {
          setExitCode: () => personEffects.push('exit code'),
          ignoreRejections: () => personEffects.push('ignore'),
          exitAfter: () => personEffects.push('exit after'),
        },
      )
      const send = app.send({ operationId: 'operation-refused-event', text: 'ask' })
      await waitUntil(() => app.storageFailure() !== undefined, 'the latched failure')

      assert.equal(laneStops, 1)
      assert.equal(lane.failed(), true)
      assert.equal(EXIT_STORAGE_FAILURE, 75)
      assert.match(lane.line(), /^braid: storage failure: .+; exiting 75\n$/u)
      assert.match(lane.line(), /Interaction interaction-[0-9a-f]+ is unknown/u)
      assert.deepEqual(effects, ['exit code 75', 'ignore rejections', 'exit 75 after 30000 ms'])
      assert.equal(personStops, 0)
      assert.equal(person.failed(), false)
      assert.deepEqual(personEffects, [])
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

test("a lane's process exits 75 even when the latched store's writes reject unhandled", async () => {
  // 2026-11-30, a real lane: Braid printed its storage-failure line, then a write the latched
  // journal rejected went unhandled and Node ended the process with exit 1, which the lane read as
  // a crash and restarted five times. The child latches a real store the way a lane's Braid does,
  // leaves its send's rejection unhandled, and must still exit 75.
  const root = await mkdtemp(join(tmpdir(), 'braid-storage-exit-child-'))
  try {
    const child = new URL('./support/storage-exit-child.js', import.meta.url)
    const result = spawnSync(process.execPath, [fileURLToPath(child), root], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(result.status, EXIT_STORAGE_FAILURE, `${result.stdout}\n${result.stderr}`)
    assert.doesNotMatch(result.stderr, /triggerUncaughtException/u, result.stderr)
    assert.match(result.stdout, /^latched: Interaction interaction-[0-9a-f]+ is unknown$/mu)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
