// Run as a child by storage-failure-ends.test.ts: a real encrypted store latched by a refused
// provider event, watched with the real process effects the way a lane's Braid is. The send's
// rejection is left unhandled, as the runtime's stray journal writes were; the exit must stay 75.
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MemoryCredentialStore } from '../../src/adapters/credentials/memory.js'
import { createDurableBraidApplication, DETERMINISTIC_PROFILE } from '../../src/app/composition.js'
import { watchStorageFailure } from '../../src/bin/storage-failure-exit.js'
import type { BraidRuntimeEvent } from '../../src/domain/runtime-events.js'
import { SequenceIds } from '../../src/ports/ids.js'
import { interactionResponseRunCapabilities } from './run-capabilities.js'

const root = process.argv[2] ?? ''
const workspace = join(root, 'workspace')
const keyPath = join(root, 'database.key')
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
  execution: {
    capabilities: () => interactionResponseRunCapabilities(),
    async *streamTurn(): AsyncIterable<BraidRuntimeEvent> {
      yield { type: 'text_delta', text: 'Invented reply before the refused event.' }
      yield { type: 'interaction.cancel', id: 'interaction-never-requested', reason: 'resolved' }
    },
  },
})
const { app } = opened
app.initialize(workspace)
await app.whenDurable()
watchStorageFailure(app, () => {}, { BRAID_EXIT_ON_STORAGE_FAILURE: '1' })
const send = app.send({ operationId: 'operation-refused-event', text: 'ask' })
const deadline = Date.now() + 10_000
while (app.storageFailure() === undefined && Date.now() < deadline)
  await new Promise((resolve) => setTimeout(resolve, 10))
process.stdout.write(`latched: ${app.storageFailure() ?? 'never'}\n`)
// Left unhandled on purpose: the latched journal rejects it as the store closes.
void send.completion.then(() => undefined)
await opened.storage.close().catch(() => undefined)
