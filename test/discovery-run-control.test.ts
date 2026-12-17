import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  type CoordinationControlAccess,
  type CoordinationReadAccess,
  createInMemoryRunContext,
  createSupervisor,
  serveCoordinationMcp,
} from '@tangle-network/agent-runtime/kernel'
import { discoverySource } from '../src/adapters/attention/discovery-source.js'
import { AgentQueueController } from '../src/app/agent-queue.js'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { createDurableBraidApplication } from '../src/app/composition.js'
import { queryDetails } from '../src/views/shared/semantic-details.js'
import { queueDraftHidden } from './support/queue-answer-draft.js'

// The run side of braid-parity I4, exactly as disco's runner/run-handles.mjs serves it: Runtime's own
// onReadReady/onControlReady values, kept in memory and answered on one owner-only socket per run.
async function serveRunHandles(
  runtimeDir: string,
  runId: string,
  handles: () => {
    readonly read?: CoordinationReadAccess
    readonly control?: CoordinationControlAccess
  },
): Promise<Server> {
  const directory = join(runtimeDir, 'disco', 'run-handles')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const path = join(
    directory,
    `${createHash('sha256').update(runId).digest('hex').slice(0, 32)}.sock`,
  )
  const server = createServer((connection) => {
    let buffer = ''
    connection.setEncoding('utf8')
    connection.on('data', (chunk: string) => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      const request = JSON.parse(buffer.slice(0, end)) as { verb?: string; runId?: string }
      const { read, control } = handles()
      connection.end(
        `${JSON.stringify(
          request.verb === 'handles' && request.runId === runId
            ? { runId, handles: [{ actorId: 'root-manager', read, control }] }
            : { error: 'this socket serves another run' },
        )}\n`,
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  await chmod(path, 0o600)
  return server
}

test('a Discovery run attached by run id is steered and cancelled through Runtime control, with no exported variable', {
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-discovery-control-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  // A Unix socket path is at most 107 bytes, so the runtime directory gets its own short temp name.
  const runtimeDir = await mkdtemp(join(tmpdir(), 'bd-'))
  await chmod(runtimeDir, 0o700)
  const key = join(root, 'database.key')
  await writeFile(key, randomBytes(32), { mode: 0o600 })
  const previousRuntimeDir = process.env.XDG_RUNTIME_DIR
  process.env.XDG_RUNTIME_DIR = runtimeDir
  const runId = 'braid-discovery-control-20261214a'
  const durable = await createDurableBraidApplication({
    path: join(root, 'braid.sqlite'),
    storageRoot: root,
    workspaceRoot: workspace,
    databaseKeySource: { type: 'file' as const, path: key, workspaceRoot: workspace },
    credentialStore: new MemoryCredentialStore(),
  })
  const runtimeContext = createInMemoryRunContext()
  let draftHidden = false
  const delivered = new Map<string, string[]>()
  const releases = new Map<string, () => void>()
  let read: CoordinationReadAccess | undefined
  let control: CoordinationControlAccess | undefined
  let socket: Server | undefined
  try {
    durable.app.initialize(workspace)
    socket = await serveRunHandles(runtimeDir, runId, () => ({
      ...(read === undefined ? {} : { read }),
      ...(control === undefined ? {} : { control }),
    }))
    const result = await createSupervisor().run(
      {
        name: 'discovery-control',
        async act(_, scope) {
          const server = await serveCoordinationMcp({
            scope,
            blobs: runtimeContext.blobs,
            authentication: true,
            identity: { runId, actorId: 'root-manager' },
            perWorker: { maxIterations: 1, maxTokens: 10 },
            toolNames: ['spawn_worker'],
            onReadReady: (access) => {
              read = { url: access.url, headers: { ...access.headers } }
            },
            onControlReady: (access) => {
              control = { ...access, headers: { ...access.headers } }
            },
            makeWorkerAgent(profile) {
              const name = profile.name
              assert.ok(name)
              let release = () => {}
              const ended = new Promise<void>((resolve) => {
                release = resolve
              })
              releases.set(name, release)
              return {
                name,
                act: async () => {
                  throw new Error('The real executor must run')
                },
                executorSpec: {
                  profile,
                  harness: null,
                  executor: {
                    runtime: 'inline',
                    async *execute(task: unknown) {
                      yield {
                        kind: 'progress' as const,
                        progress: { kind: 'text_delta' as const, text: `${name}: ${String(task)}` },
                      }
                      await ended
                    },
                    deliver(message: unknown) {
                      delivered.set(name, [...(delivered.get(name) ?? []), JSON.stringify(message)])
                      return true
                    },
                    async teardown() {
                      release()
                      return { destroyed: true }
                    },
                    resultArtifact() {
                      return {
                        outRef: `file:${name}`,
                        out: name,
                        spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 1 },
                      }
                    },
                  },
                },
              }
            },
          })
          try {
            for (const name of ['Surveyor', 'Checker']) {
              const response = await fetch(server.url, {
                method: 'POST',
                headers: {
                  ...server.headers,
                  'content-type': 'application/json',
                  accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'tools/call',
                  params: {
                    name: 'spawn_worker',
                    arguments: { profile: { name }, label: name, task: `actual-${name}` },
                  },
                }),
              })
              assert.equal(response.status, 200)
              const reply = (await response.json()) as { result: { isError?: boolean } }
              assert.ok(!reply.result.isError)
            }
            const controller = createApplicationUiController(durable.app)
            // Attach by run id: Braid asks the run's socket; no environment variable names a handle.
            const workersDeadline = performance.now() + 30_000
            for (;;) {
              const attached = await controller.dispatch({
                type: 'headless-command',
                command: 'refresh_supervision',
                params: { discoveryRunId: runId },
              })
              assert.equal(attached.kind, 'accepted', JSON.stringify(attached))
              const { workers } = durable.app.state()
              if (workers.length === 2 && workers.every((worker) => worker.status === 'running'))
                break
              assert.ok(
                performance.now() < workersDeadline,
                JSON.stringify(durable.app.state().workers),
              )
              await new Promise((resolve) => setTimeout(resolve, 25))
            }
            const [supervisor] = durable.app.state().supervisors
            assert.ok(supervisor)
            assert.equal(supervisor.discoveryRunId, runId)
            assert.equal(supervisor.remoteControl, true)
            assert.equal(supervisor.remoteEndpointEnv, undefined)
            assert.equal(supervisor.conversationId, durable.app.state().conversationId)
            assert.deepEqual(
              durable.app
                .state()
                .workers.map((worker) => worker.title)
                .sort(),
              ['Checker', 'Surveyor'],
            )
            const view = controller.view()
            assert.equal(view.capabilities['supervisor.worker.steer']?.available, true)
            assert.equal(view.capabilities['supervisor.worker.cancel']?.available, true)
            assert.equal(
              queryDetails(durable.app.state(), {
                entityType: 'supervisor',
                entityId: supervisor.id,
              }).data.controls,
              'runtime-control',
            )

            const worker = (title: string) => {
              const found = durable.app.state().workers.find((record) => record.title === title)
              assert.ok(found)
              return found
            }
            const steered = await controller.dispatch({
              type: 'headless-command',
              command: 'steer_worker',
              operationId: 'operation-discovery-steer-1',
              params: {
                supervisorId: supervisor.id,
                workerId: worker('Surveyor').id,
                text: 'bp-disco-steer-marker',
              },
            })
            assert.equal(steered.kind, 'accepted', JSON.stringify(steered))
            assert.match(JSON.stringify(steered), /"effect":"delivered"/u)
            assert.ok(
              delivered
                .get('Surveyor')
                ?.some((message) => message.includes('bp-disco-steer-marker')),
            )
            // A repeated operation id returns the first answer instead of steering twice.
            await controller.dispatch({
              type: 'headless-command',
              command: 'steer_worker',
              operationId: 'operation-discovery-steer-1',
              params: {
                supervisorId: supervisor.id,
                workerId: worker('Surveyor').id,
                text: 'bp-disco-steer-marker',
              },
            })
            assert.equal(delivered.get('Surveyor')?.length, 1)

            const cancelled = await controller.dispatch({
              type: 'headless-command',
              command: 'cancel_worker',
              operationId: 'operation-discovery-cancel-1',
              params: { supervisorId: supervisor.id, workerId: worker('Checker').id },
            })
            assert.equal(cancelled.kind, 'accepted', JSON.stringify(cancelled))
            assert.match(JSON.stringify(cancelled), /"effect":"cancelled"/u)
            const cancelDeadline = performance.now() + 30_000
            while (worker('Checker').status !== 'cancelled') {
              assert.ok(performance.now() < cancelDeadline, JSON.stringify(worker('Checker')))
              await controller.dispatch({
                type: 'headless-command',
                command: 'refresh_supervision',
                params: {},
              })
              await new Promise((resolve) => setTimeout(resolve, 25))
            }

            draftHidden = await queueDraftHidden(runId, runtimeDir, workspace)
            const queue = new AgentQueueController([discoverySource(runId, 'local')], () => {})
            try {
              await queue.refresh()
              const surveyor = queue.view().rows.find((row) => row.title === 'Surveyor')
              assert.ok(surveyor && surveyor.actions.includes('cancel'))
              const receipt = await queue.dispatch({
                kind: 'cancel',
                id: surveyor.id,
                binding: surveyor.binding,
                operationId: 'console-cancel-surveyor',
              })
              assert.match(receipt, /Runtime acknowledged · cancelled/u)
              await queue.refresh()
              assert.equal(queue.view().rows.find((row) => row.id === surveyor.id)?.state, 'done')
            } finally {
              await queue.close()
            }
            releases.get('Surveyor')?.()
            for (;;) {
              const settled = await scope.next()
              if (!settled) break
            }
            return { steered: true, cancelled: true }
          } finally {
            await server.close()
          }
        },
      },
      {},
      {
        ...runtimeContext,
        budget: { maxIterations: 10, maxTokens: 1000, deadlineMs: 50_000 },
        runId,
      },
    )
    assert.equal(result.kind, 'winner', 'the isolated worker controls must complete')
    assert.ok(draftHidden, 'a queue draft must stay out of terminal frames')
    assert.ok(read !== undefined && control !== undefined)
    // Neither capability reaches the journal or state: they keep only the run id.
    const journaled = `${JSON.stringify(durable.app.events())}${JSON.stringify(durable.app.state())}`
    assert.ok(journaled.includes(runId))
    for (const secret of [
      read.url,
      control.url,
      ...Object.values(read.headers),
      ...Object.values(control.headers),
    ])
      assert.ok(!journaled.includes(secret))
  } finally {
    await durable.storage.close()
    for (const release of releases.values()) release()
    await new Promise<void>((resolve) =>
      socket === undefined ? resolve() : socket.close(() => resolve()),
    )
    if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previousRuntimeDir
    await rm(root, { recursive: true, force: true })
    await rm(runtimeDir, { recursive: true, force: true })
  }
})
