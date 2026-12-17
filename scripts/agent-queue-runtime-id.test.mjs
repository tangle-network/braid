import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  createInMemoryRunContext,
  createSupervisor,
  serveCoordinationMcp,
} from '@tangle-network/agent-runtime/kernel'

const execute = promisify(execFile)

test('the queue publishes bounded identifiers from a live Runtime tree', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bqi-'))
  const run = 'public-test-run'
  const worker = 'record-'.repeat(85)
  const directory = join(home, 'disco', 'run-handles')
  const socket = join(
    directory,
    createHash('sha256').update(run).digest('hex').slice(0, 32) + '.sock',
  )
  const ctx = createInMemoryRunContext()
  const cli = resolve('dist/bin/braid.js')
  let passed = false
  let stage = 'starting the supervisor'
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const result = await createSupervisor().run(
      {
        name: 'report',
        async act(_, scope) {
          stage = 'opening Runtime MCP'
          const server = await serveCoordinationMcp({
            scope,
            blobs: ctx.blobs,
            authentication: true,
            identity: { runId: worker, actorId: 'reporter' },
            perWorker: { maxIterations: 1, maxTokens: 10 },
            toolNames: ['spawn_worker', 'observe_agent'],
            makeWorkerAgent(profile) {
              return {
                name: 'report-worker',
                async act() {
                  return 'report complete'
                },
                executorSpec: {
                  profile,
                  harness: null,
                  executor: {
                    runtime: 'inline',
                    async *execute() {
                      yield {
                        kind: 'progress',
                        progress: { kind: 'text_delta', text: 'report complete' },
                      }
                    },
                    async teardown() {
                      return { destroyed: true }
                    },
                    resultArtifact() {
                      return {
                        outRef: 'report',
                        out: 'report complete',
                        spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 1 },
                      }
                    },
                  },
                },
              }
            },
          })
          const handles = createServer((connection) => {
            let request = ''
            connection.setEncoding('utf8')
            connection.on('data', (chunk) => {
              request += chunk
              if (!request.includes('\n')) return
              const query = JSON.parse(request)
              const reply =
                query.runId === run && query.verb === 'handles'
                  ? { runId: run, handles: [{ read: server.readOnly }] }
                  : { error: 'Unknown run' }
              connection.end(JSON.stringify(reply) + '\n')
            })
          })
          try {
            await new Promise((resolve) => handles.listen(socket, resolve))
            await chmod(socket, 0o600)
            stage = 'creating one fixture worker'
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
                  arguments: {
                    profile: { name: 'report-worker' },
                    label: 'report-worker',
                    task: 'Prepare a report',
                  },
                },
              }),
            })
            assert.ok(response.ok && !(await response.json()).result.isError)
            stage = 'reading the worker from the built CLI'
            const processResult = await execute(process.execPath, [cli, 'agents', '--json'], {
              cwd: home,
              env: {
                HOME: home,
                XDG_RUNTIME_DIR: home,
                PATH: home,
                BRAID_DISCOVERY_RUNS: run,
              },
              timeout: 20_000,
            }).catch((error) => {
              if (error.code !== 1) throw error
              return error
            })
            // This isolated PATH has no Fleet CLI. The Runtime worker must survive that failure.
            assert.equal(processResult.code, 1)
            const { stdout } = processResult
            const queue = JSON.parse(stdout)
            const place = process.platform === 'darwin' ? 'mac' : hostname().toLowerCase()
            assert.deepEqual(queue.unavailable, [place + ' fleet'])
            const row = queue.rows.find((row) => row.source === 'runtime-worker')
            assert.ok(row, 'the real Runtime worker must be present')
            stage = 'checking the worker and parent identifiers'
            passed = Boolean(
              row.parentId &&
                row.parentId.length <= 512 &&
                row.id.length <= 512 &&
                !stdout.includes(worker),
            )
            // Join the real child before closing its coordination endpoint.
            while (await scope.next()) {
              // Consume the remaining child outcomes.
            }
            return {}
          } finally {
            await new Promise((resolve) => handles.close(resolve))
            await server.close()
          }
        },
      },
      {},
      { ...ctx, runId: worker, budget: { maxIterations: 5, maxTokens: 100, deadlineMs: 30_000 } },
    )
    assert.equal(result.kind, 'winner', 'Runtime fixture stopped while ' + stage)
    assert.ok(passed, 'a long Runtime identity must stay out of the public snapshot')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
