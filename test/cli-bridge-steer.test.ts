/**
 * Mid-turn steering through the shipped entry: `braid rpc` over one CLI Bridge connection, as a
 * client drives it. The Bridge is the runtime fixture and publishes, for the named runner, the
 * document cli-bridge publishes for a runner it keeps in one retained process. No model is called.
 *
 * Braid must take steering from that document through the provider, send the steer to the exact
 * running turn, and answer the client only after the Bridge acknowledges it.
 */
import assert from 'node:assert/strict'
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { BraidResponse } from '../src/views/headless/protocol.js'
import { startRuntimeBridgeServer } from './support/runtime-bridge-server.js'

const runners = [
  { harness: 'claude-code', model: 'claude-opus-5-5' },
  { harness: 'codex', model: 'gpt-5.5' },
] as const

type Reply = Exclude<BraidResponse, { readonly type: 'event' }>

/** One `braid rpc` child: requests go in as JSON lines, direct replies come back by request id. */
function rpcClient(child: ChildProcessWithoutNullStreams) {
  const waiting = new Map<string, (reply: Reply) => void>()
  let buffered = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString()
    for (;;) {
      const end = buffered.indexOf('\n')
      if (end < 0) return
      const line = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      if (line.trim().length === 0) continue
      const reply = JSON.parse(line) as BraidResponse
      if (reply.type === 'event' || reply.requestId === undefined) continue
      waiting.get(reply.requestId)?.(reply)
      waiting.delete(reply.requestId)
    }
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  child.stdin.on('error', () => {})
  let next = 0
  const request = (command: string, fields: Record<string, unknown> = {}): Promise<Reply> => {
    next += 1
    const requestId = `request-${next}`
    const reply = new Promise<Reply>((resolveReply, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${command} got no reply within 30 s\n${stderr}`)),
        30_000,
      )
      waiting.set(requestId, (value) => {
        clearTimeout(timer)
        resolveReply(value)
      })
    })
    child.stdin.write(`${JSON.stringify({ version: 1, requestId, command, ...fields })}\n`)
    return reply
  }
  return { request, stderr: () => stderr }
}

interface FullState {
  readonly state: {
    readonly runs: ReadonlyArray<{ readonly id: string; readonly status: string }>
    readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>
  }
  readonly view: {
    readonly capabilities: Readonly<
      Record<string, { readonly available: boolean; readonly reason?: string } | undefined>
    >
  }
}

for (const { harness, model } of runners) {
  test(`a steer sent while a ${harness} turn runs reaches that run through braid rpc and waits for the Bridge`, {
    timeout: 120_000,
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), `braid-steer-${harness}-`))
    const bearer = randomBytes(24).toString('hex')
    const marker = `STEER_MARKER_${randomBytes(6).toString('hex')}`
    const bridge = await startRuntimeBridgeServer({
      expectedBearer: bearer,
      advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
      nativeRetainedBackends: [harness],
      holdStreams: true,
      responseText: 'FIRST_OUTPUT',
    })
    let child: ChildProcessWithoutNullStreams | undefined
    try {
      const workspace = join(root, 'workspace')
      const run = join(root, 'run')
      await mkdir(workspace, { recursive: true })
      await mkdir(run)
      const profilePath = join(run, 'profile.json')
      const key = join(run, 'db.key')
      const config = join(run, 'braid.json')
      await writeFile(
        profilePath,
        JSON.stringify({ name: 'steer-proof', harness, model: { default: model } }),
        { mode: 0o600 },
      )
      await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 })
      const now = new Date().toISOString()
      const id = 'connection-steer-bridge'
      await writeFile(
        config,
        JSON.stringify({
          connectionId: id,
          databaseKeyFile: key,
          connections: [
            {
              id,
              kind: 'cli-bridge',
              name: 'Steer proof bridge',
              endpoint: bridge.endpoint,
              createdAt: now,
              updatedAt: now,
              lastHealth: { status: 'unknown' },
              providerOptions: { transport: 'local', capabilityHints: ['stream', 'usage'] },
            },
          ],
        }),
        { mode: 0o600 },
      )
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NO_COLOR: '1',
        NODE_NO_WARNINGS: '1',
        BRAID_CLI_BRIDGE_ENDPOINT: bridge.endpoint,
        BRAID_CLI_BRIDGE_AUTH: bearer,
        BRAID_STATE_PATH: join(run, 'braid.sqlcipher'),
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: join(root, 'data'),
      }
      delete env.FORCE_COLOR
      child = spawn(
        process.execPath,
        [
          resolve('dist/bin/braid.js'),
          'rpc',
          '--workspace',
          workspace,
          '--config',
          config,
          '--profile',
          profilePath,
          '--runner',
          harness,
        ],
        { cwd: workspace, env, stdio: ['pipe', 'pipe', 'pipe'] },
      )
      const closed = once(child, 'close')
      const rpc = rpcClient(child)
      const full = async (): Promise<FullState> => {
        const reply = await rpc.request('get_state', { params: { projection: 'full' } })
        assert.equal(reply.type, 'state', JSON.stringify(reply))
        return reply as unknown as FullState
      }
      const until = async (
        what: string,
        predicate: (value: FullState) => boolean,
      ): Promise<FullState> => {
        const deadline = performance.now() + 30_000
        for (;;) {
          const value = await full()
          if (predicate(value)) return value
          if (performance.now() >= deadline)
            throw new Error(
              `Timed out waiting for ${what}: ${JSON.stringify(value.state.runs)}\n${rpc.stderr()}`,
            )
          await new Promise((resolveWait) => setTimeout(resolveWait, 25))
        }
      }

      const initialized = await rpc.request('initialize', { params: { workspace } })
      assert.equal(initialized.type, 'ack', JSON.stringify(initialized))
      const sent = await rpc.request('send', {
        operationId: 'op-steer-proof-send',
        params: { text: 'Work until steered.' },
      })
      assert.equal(sent.type, 'ack', JSON.stringify(sent))

      // The turn runs in the runner's retained session, and Braid reports steering from the provider.
      const running = await until('a streaming run', ({ state }) =>
        state.runs.some((candidate) => candidate.status === 'streaming'),
      )
      assert.equal(bridge.sessions.length, 1, 'the turn did not open a retained Bridge session')
      assert.deepEqual(
        running.view.capabilities['run.steer'],
        { available: true, source: 'provider' },
        `${harness}: Braid does not report steering for a route whose Bridge document proves it`,
      )

      const steered = await rpc.request('steer', {
        operationId: 'op-steer-proof-steer',
        params: { text: marker },
      })
      assert.equal(steered.type, 'ack', JSON.stringify(steered))
      assert.equal(steered.type === 'ack' && steered.control, 'steer')
      assert.equal(steered.type === 'ack' && steered.outcome, 'accepted')
      // The acknowledgement followed the Bridge: by now it holds the steer for the exact run.
      const turn = bridge.requests.at(-1)
      assert.ok(turn)
      assert.equal(bridge.steers.length, 1)
      assert.equal(bridge.steers[0]?.message, marker)
      assert.equal(bridge.steers[0]?.operationId, 'op-steer-proof-steer')
      assert.equal(bridge.steers[0]?.sessionId, turn.sessionId)
      assert.equal(bridge.steers[0]?.run.runId, turn.runId)

      // A client retry of the same operation is answered from the journal, not sent again.
      const retried = await rpc.request('steer', {
        operationId: 'op-steer-proof-steer',
        params: { text: marker },
      })
      assert.equal(retried.type, 'ack', JSON.stringify(retried))
      assert.equal(retried.type === 'ack' && retried.outcome, 'accepted')
      assert.equal(bridge.steers.length, 1)

      bridge.complete()
      const finished = await until('a completed run', ({ state }) =>
        state.runs.some((candidate) => candidate.status === 'completed'),
      )
      assert.equal(finished.state.runs.length, 1, 'the steer started another run')
      // The marker exists only in the steer text; the same run's output carries it.
      assert.ok(
        finished.state.messages.some(
          (message) => message.role !== 'user' && message.text.includes(marker),
        ),
        JSON.stringify(finished.state.messages),
      )

      const stopped = await rpc.request('shutdown', {
        operationId: 'op-steer-proof-shutdown',
        params: { mode: 'wait' },
      })
      assert.equal(stopped.type, 'ack', JSON.stringify(stopped))
      child.stdin.end()
      const [code] = await closed
      assert.equal(code, 0, rpc.stderr())
      assert.ok(!rpc.stderr().includes(bearer), 'braid rpc printed the Bridge bearer')
    } finally {
      if (child !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await once(child, 'close')
      }
      await bridge.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}
