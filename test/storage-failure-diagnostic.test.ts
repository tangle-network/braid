/**
 * A latched storage failure records where the failing write came from. The terminal shows only the
 * message, and the intermittent "Invalid replay cursor" latch (tangle-network/braid#261) could not
 * be traced from it: neither a release evidence run nor a lane whose store failed kept a stack.
 * A real encrypted store, a provider event the reducer refuses, and the latch it raises:
 *
 * | Reader | Expected |
 * |---|---|
 * | `storageFailureDiagnostic()` | the message, the error name and Braid's own call frames |
 * | `<store>.storage-failure.json` | the same record, private to the owner |
 * | `--record-state` | the same record, so an evidence run's artifact names the frames |
 * | every frame | no absolute path: each is cut to its package part |
 * | a healthy reopened store | no diagnostic |
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createDurableBraidApplication, DETERMINISTIC_PROFILE } from '../src/app/composition.js'
import { recordInterfaceState } from '../src/bin/interface-state-recorder.js'
import type { BraidRuntimeEvent } from '../src/domain/runtime-events.js'
import type { ExecutionPort } from '../src/ports/execution.js'
import { SequenceIds } from '../src/ports/ids.js'
import { storageFailurePath } from '../src/startup/durable-runtime.js'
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

test('a storage failure keeps its frames beside the store and in the recorded state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-storage-diagnostic-'))
  const workspace = join(root, 'workspace')
  const path = join(root, 'braid.sqlite')
  const keyPath = join(root, 'database.key')
  const credentialStore = new MemoryCredentialStore()
  try {
    await mkdir(workspace)
    await writeFile(keyPath, randomBytes(32), { mode: 0o600 })
    const open = (execution: ExecutionPort) =>
      createDurableBraidApplication({
        path,
        storageRoot: root,
        workspaceRoot: workspace,
        databaseKeySource: { type: 'file' as const, path: keyPath, workspaceRoot: workspace },
        credentialStore,
        profile: DETERMINISTIC_PROFILE,
        ids: new SequenceIds(),
        execution,
      })
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = await open(refusedEventProvider(held))
    try {
      first.app.initialize(workspace)
      await first.app.whenDurable()
      assert.equal(first.app.storageFailureDiagnostic(), undefined)
      const send = first.app.send({ operationId: 'operation-refused-event', text: 'ask' })
      await waitUntil(() => first.app.storageFailure() !== undefined, 'the latched failure')

      const diagnostic = first.app.storageFailureDiagnostic()
      assert.ok(diagnostic, 'a latched failure has a diagnostic')
      assert.equal(diagnostic.message, first.app.storageFailure())
      assert.match(diagnostic.message, /Interaction interaction-[0-9a-f]+ is unknown/u)
      assert.ok(diagnostic.name.length > 0, diagnostic.name)
      assert.ok(!Number.isNaN(Date.parse(diagnostic.at)), diagnostic.at)
      assert.ok(
        diagnostic.frames.some((frame) => /\((?:src|dist)\/[^)]+:\d+:\d+\)$/u.test(frame)),
        diagnostic.frames.join('\n'),
      )
      for (const frame of diagnostic.frames)
        assert.doesNotMatch(frame, /(?:^|[\s(])(?:file:\/\/)?\//u, frame)

      const recorded = JSON.parse(await readFile(storageFailurePath(path), 'utf8')) as unknown
      assert.deepEqual(recorded, diagnostic)
      assert.equal((await stat(storageFailurePath(path))).mode & 0o777, 0o600)

      const statePath = join(root, 'record', 'state.json')
      await recordInterfaceState(statePath, createApplicationUiController(first.app))
      const state = JSON.parse(await readFile(statePath, 'utf8')) as {
        storageFailureDiagnostic?: unknown
      }
      assert.deepEqual(state.storageFailureDiagnostic, diagnostic)

      release()
      await Promise.race([
        send.completion.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ])
    } finally {
      release()
      await first.storage.close()
    }

    const reopened = await open({ async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {} })
    try {
      await reopened.app.whenDurable()
      assert.equal(reopened.app.storageFailure(), undefined)
      assert.equal(reopened.app.storageFailureDiagnostic(), undefined)
    } finally {
      await reopened.storage.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
