/**
 * One `braid rpc` child process over a CLI Bridge connection, as a client drives the shipped
 * entry: a private workspace, state file and configuration, requests in as JSON lines and direct
 * replies back by request id.
 */
import assert from 'node:assert/strict'
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import type { BraidResponse } from '../../src/views/headless/protocol.js'
import type { HeadlessState } from '../../src/views/shared/models.js'

export type BraidRpcReply = Exclude<BraidResponse, { readonly type: 'event' }>

export interface BraidRpcFullState {
  readonly state: {
    readonly runs: ReadonlyArray<
      Pick<
        HeadlessState['runs'][number],
        'id' | 'status' | 'cursor' | 'cursorCommittedSequence' | 'providerSessionId'
      >
    >
    readonly messages: ReadonlyArray<{ readonly role: string; readonly text: string }>
  }
  readonly view: {
    readonly capabilities: Readonly<
      Record<string, { readonly available: boolean; readonly reason?: string } | undefined>
    >
  }
}

export interface BraidRpcHome {
  /** Holds the workspace, state file and configuration; a restart reuses it. */
  readonly root: string
  readonly workspace: string
  remove(): Promise<void>
}

export interface BraidRpcProcess {
  /** Open the terminal on this same conversation and encrypted database after the RPC exits. */
  readonly terminalSetup: {
    readonly workspace: string
    readonly arguments: readonly string[]
    readonly environment: NodeJS.ProcessEnv
  }
  readonly workspace: string
  request(command: string, fields?: Record<string, unknown>): Promise<BraidRpcReply>
  full<State extends BraidRpcFullState = BraidRpcFullState>(): Promise<State>
  until<State extends BraidRpcFullState = BraidRpcFullState>(
    what: string,
    predicate: (value: State) => boolean,
  ): Promise<State>
  /** Ask for a waiting shutdown and require a clean exit that never printed the bearer. */
  shutdown(mode?: 'wait' | 'detach'): Promise<void>
  /** End the child if a failed test left it alive. */
  kill(): Promise<void>
  stderr(): string
}

export async function createBraidRpcHome(name: string): Promise<BraidRpcHome> {
  const root = await mkdtemp(join(tmpdir(), `braid-${name}-`))
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  await mkdir(join(root, 'run'))
  await writeFile(join(root, 'run', 'db.key'), randomBytes(32).toString('hex'), { mode: 0o600 })
  return { root, workspace, remove: () => rm(root, { recursive: true, force: true }) }
}

export async function startBraidRpc(options: {
  readonly home: BraidRpcHome
  readonly profile?: AgentProfile
  readonly harness: string
  readonly model: string
  readonly endpoint: string
  readonly bearer: string
  readonly inlineProfile?: boolean
}): Promise<BraidRpcProcess> {
  const { home, harness, model, endpoint, bearer } = options
  const run = join(home.root, 'run')
  const profilePath = join(run, 'profile.json')
  const config = join(run, 'braid.json')
  await writeFile(
    profilePath,
    JSON.stringify(options.profile ?? { name: 'rpc-proof', harness, model: { default: model } }),
    { mode: 0o600 },
  )
  const now = new Date().toISOString()
  const id = 'connection-rpc-proof-bridge'
  await writeFile(
    config,
    JSON.stringify({
      ...(options.inlineProfile ? { profile: options.profile } : {}),
      connectionId: id,
      databaseKeyFile: join(run, 'db.key'),
      connections: [
        {
          id,
          kind: 'cli-bridge',
          name: 'Proof bridge',
          endpoint,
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
    BRAID_CLI_BRIDGE_ENDPOINT: endpoint,
    BRAID_CLI_BRIDGE_AUTH: bearer,
    BRAID_STATE_PATH: join(run, 'braid.sqlcipher'),
    XDG_CONFIG_HOME: join(home.root, 'config'),
    XDG_DATA_HOME: join(home.root, 'data'),
  }
  delete env.FORCE_COLOR
  const args = [
    '--workspace',
    home.workspace,
    '--config',
    config,
    ...(options.inlineProfile ? [] : ['--profile', profilePath]),
    '--runner',
    harness,
  ]
  const binary = resolve('dist/bin/braid.js')
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [binary, 'rpc', ...args], {
    cwd: home.workspace,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  const waiting = new Map<string, (reply: BraidRpcReply) => void>()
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
  const request = (
    command: string,
    fields: Record<string, unknown> = {},
  ): Promise<BraidRpcReply> => {
    next += 1
    const requestId = `request-${next}`
    const reply = new Promise<BraidRpcReply>((resolveReply, reject) => {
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
  const full = async <State extends BraidRpcFullState>(): Promise<State> => {
    const reply = await request('get_state', { params: { projection: 'full' } })
    assert.equal(reply.type, 'state', JSON.stringify(reply))
    return reply as unknown as State
  }
  const until = async <State extends BraidRpcFullState>(
    what: string,
    predicate: (value: State) => boolean,
  ): Promise<State> => {
    const deadline = performance.now() + 30_000
    for (;;) {
      const value = await full<State>()
      if (predicate(value)) return value
      if (performance.now() >= deadline)
        throw new Error(
          `Timed out waiting for ${what}: ${JSON.stringify(value.state.runs)}\n${stderr}`,
        )
      await new Promise((resolveWait) => setTimeout(resolveWait, 25))
    }
  }
  const initialized = await request('initialize', { params: { workspace: home.workspace } })
  assert.equal(initialized.type, 'ack', JSON.stringify(initialized))
  return {
    workspace: home.workspace,
    terminalSetup: { workspace: home.workspace, arguments: [binary, ...args], environment: env },
    request,
    full,
    until,
    stderr: () => stderr,
    async shutdown(mode = 'wait') {
      const stopped = await request('shutdown', {
        operationId: `op-shutdown-${randomBytes(4).toString('hex')}`,
        params: { mode },
      })
      assert.equal(stopped.type, 'ack', JSON.stringify(stopped))
      child.stdin.end()
      const [code] = await closed
      assert.equal(code, 0, stderr)
      assert.ok(!stderr.includes(bearer), 'braid rpc printed the Bridge bearer')
    },
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGKILL')
      await closed
    },
  }
}
