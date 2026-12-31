import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDurableBraidApplication } from '../../src/app/composition.js'
import {
  createProductionComposition,
  type ProductionCompositionConfig,
} from '../../src/app/production-composition.js'
import type { ExecuteTurnInput, ExecutionPort } from '../../src/ports/execution.js'
import { RandomIds } from '../../src/ports/ids.js'
import { FileCredentialStore } from './file-credentials.js'

// Sends one CLI Bridge turn, reports its run once the provider cursor is committed, and stays
// live until the parent kills it, as a fleet lane's braid client dies mid-turn. RESTART_QUEUED names
// messages it queues behind the turn first, RESTART_DELIVERED has the runner confirm them, as one does
// just before the kill, and RESTART_DETACH has it detach the turn and close.
// RESTART_HOLD_NEXT stops the turn after the first one just before it is recorded: the file "held"
// says so, and the file "go" lets it go on.
// RESTART_LOST_LENGTH has it send a message of that length and report it as soon as its admission
// is stored.
const root = process.env.RESTART_ROOT ?? ''
const configuration = JSON.parse(
  process.env.RESTART_CONFIGURATION ?? '{}',
) as ProductionCompositionConfig
const holdNext = (execution: ExecutionPort): ExecutionPort => {
  let turns = 0
  return new Proxy(execution, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (property !== 'admit') return value.bind(target)
      return async (input: ExecuteTurnInput) => {
        if (++turns > 1) {
          await writeFile(join(root, 'held'), '')
          while (!existsSync(join(root, 'go'))) await new Promise((done) => setTimeout(done, 5))
        }
        return value.call(target, input)
      }
    },
  })
}
const { app } = await createDurableBraidApplication({
  path: join(root, 'braid.db'),
  workspaceRoot: root,
  credentialStore: new FileCredentialStore(join(root, 'credentials')),
  production: configuration,
  ...(process.env.RESTART_HOLD_NEXT === 'yes'
    ? {
        execution: holdNext(
          createProductionComposition({ ...configuration, workspaceRoot: root }).execution,
        ),
      }
    : {}),
  ids: new RandomIds(),
})
app.initialize(root)
await app.whenDurable()
const lostLength = Number(process.env.RESTART_LOST_LENGTH ?? '0')
const send = app.send({
  operationId: 'operation-killed-client-send',
  text:
    lostLength === 0
      ? 'Keep working while Braid is killed.'
      : 'Read this line. '.repeat(Math.ceil(lostLength / 16)).slice(0, lostLength),
})
await send.admissionReady
const ready = () => {
  const run = app.state().runs[0]
  return lostLength === 0
    ? (run?.lastProviderSequence ?? 0) >= 2
    : run?.retainedAdmission !== undefined
}
while (!ready()) {
  await new Promise((resolve) => setTimeout(resolve, 1))
}
const queued = JSON.parse(process.env.RESTART_QUEUED ?? '[]') as readonly {
  readonly operationId: string
  readonly text: string
}[]
for (const input of queued) {
  await app.queueInput({ ...input, runId: send.runId }).completion
  if (process.env.RESTART_DELIVERED !== 'yes') continue
  const { acknowledgement } = await app.steer({
    operationId: `${input.operationId}:deliver`,
    runId: send.runId,
    text: input.text,
  })
  if (acknowledgement.outcome !== 'accepted') throw new Error(JSON.stringify(acknowledgement))
}
await app.whenDurable()
if (process.env.RESTART_DETACH === 'yes') {
  const detached = await app.detachRun({
    operationId: 'operation-killed-client-detach',
    runId: send.runId,
  })
  await detached.completion
  await app.close()
}
process.stdout.write(`ready ${send.runId}\n`)
setInterval(() => undefined, 60_000)
