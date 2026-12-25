/**
 * Proof only, never on a branch: Braid's terminal over a real CLI Bridge process
 * (BRAID_TEST_BRIDGE_ENTRY, or the package Braid installs) and a real Claude Code (CLAUDE_BIN),
 * with a scripted model on loopback.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { resolveCliBridgeCommand } from '../src/adapters/connections/local-cli-bridge-process.js'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import type { BraidApplication } from '../src/app/application.js'
import { createDurableBraidApplication } from '../src/app/composition.js'
import { canonicalDigest } from '../src/domain/canonical.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { createConnectionId, createOperationId } from '../src/domain/ids.js'
import { isLiveRunStatus } from '../src/domain/state.js'
import { RandomIds } from '../src/ports/ids.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FlowRecording } from './support/flow-recording.js'

const NOW = '2026-12-25T00:00:00.000Z'
const claude = process.env.CLAUDE_BIN ?? ''

// biome-ignore lint/suspicious/noExplicitAny: the scripted model reads whatever the runner sends.
type Block = Record<string, any>

function words(content: unknown): string {
  if (typeof content === 'string') return content
  return ((content as Block[] | undefined) ?? [])
    .map(
      (block) =>
        block.text ??
        (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')),
    )
    .join(' ')
}

function background(seconds: number): Block {
  return {
    type: 'tool_use',
    name: 'Bash',
    input: {
      command: `touch job-started; sleep ${seconds}; touch job-ended; echo BGDONE`,
      description: 'background job',
      run_in_background: true,
    },
  }
}

/** What the scripted model says to the last thing the person, a tool or the finished job said. */
function plan(body: Block): Block[] {
  const messages = body.messages as Block[]
  const said = messages
    .slice(messages.findLastIndex((message) => message.role === 'assistant') + 1)
    .filter((message) => message.role === 'user')
    .map((message) => words(message.content))
    .join(' ')
  if (!(body.tools ?? []).some((tool: Block) => tool.name === 'Bash'))
    return [{ type: 'text', text: 'side' }]
  if (/WOKE-RAN/.test(said)) return [{ type: 'text', text: '[woken turn done]' }]
  if (/denied|No one can answer/i.test(said))
    return [{ type: 'text', text: '[woken turn DENIED]' }]
  if (/task-notification/.test(said))
    return [
      {
        type: 'tool_use',
        name: 'Bash',
        input: { command: 'touch woke && echo WOKE-RAN', description: 'woken command' },
      },
    ]
  if (/running in background with ID/.test(said)) return [{ type: 'text', text: '[job started]' }]
  if (/START-SHORT/.test(said)) return [background(10)]
  if (/START-FOREVER/.test(said)) return [background(600)]
  // It names the earlier messages it still holds, so a lost memory shows.
  const asked = said.match(/MESSAGE-\w+/g) ?? ['something else']
  const remembers = JSON.stringify(messages).includes('START-') ? 'remembers' : 'REMEMBERS NOTHING'
  return [{ type: 'text', text: `[answer to ${asked.join(' and ')}, ${remembers}]` }]
}

async function startModel() {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      if (!request.url?.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}')
        return
      }
      const body = JSON.parse(raw) as Block
      const blocks = plan(body)
      const id = `msg_${Math.random().toString(36).slice(2)}`
      const usage = {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      }
      const stop = blocks.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn'
      const base = { id, type: 'message', role: 'assistant', model: body.model }
      if (!body.stream) {
        const content = blocks.map((block) =>
          block.type === 'tool_use' ? { id: `toolu_${id}`, ...block } : block,
        )
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ...base, content, stop_reason: stop, stop_sequence: null, usage }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (type: string, data: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      send('message_start', {
        message: { ...base, content: [], stop_reason: null, stop_sequence: null, usage },
      })
      blocks.forEach((block, index) => {
        send('content_block_start', {
          index,
          content_block:
            block.type === 'text'
              ? { type: 'text', text: '' }
              : { type: 'tool_use', id: `toolu_${id}_${index}`, name: block.name, input: {} },
        })
        send('content_block_delta', {
          index,
          delta:
            block.type === 'text'
              ? { type: 'text_delta', text: block.text }
              : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        })
        send('content_block_stop', { index })
      })
      send('message_delta', {
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: 5 },
      })
      send('message_stop', {})
      response.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, port: (server.address() as AddressInfo).port }
}

async function until(what: string, met: () => boolean, evidence: () => string, ms = 40_000) {
  const deadline = Date.now() + ms
  while (!met()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}\n${evidence()}`)
    await sleep(50)
  }
}

interface Lane {
  readonly app: BraidApplication
  readonly recording: FlowRecording
  readonly workspace: string
  screen(): string
  type(text: string): Promise<void>
  see(text: string): Promise<void>
  starts(): number
  note(line: string): void
}

async function withLane(flow: string, run: (lane: Lane) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-proof-background-')))
  const workspace = join(root, 'work')
  await mkdir(workspace, { mode: 0o700 })
  await mkdir(join(root, 'home'))
  const model = await startModel()
  const bin = join(root, 'claude')
  await writeFile(
    bin,
    `#!/bin/bash
case "$*" in *--version*) exec ${claude} "$@";; esac
alive=""
for pid in $(cut -d' ' -f1 "$PWD/starts.log" 2>/dev/null); do kill -0 "$pid" 2>/dev/null && alive="$alive $pid"; done
flags=$(printf '%s\\n' "$@" | tr '\\n' ' ' | grep -oE -- '--(resume|session-id|fork-session|continue|print|input-format)( [a-z0-9-]+)?' | tr '\\n' ' ')
echo "$$ alive=[$alive ] $flags" >> "$PWD/starts.log"
export HOME=${join(root, 'home')} ANTHROPIC_BASE_URL=http://127.0.0.1:${model.port} ANTHROPIC_API_KEY=dummy-local-only
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
exec ${claude} "$@" < <(tee "$PWD/stdin.$$")
`,
    { mode: 0o700 },
  )
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  const entry = process.env.BRAID_TEST_BRIDGE_ENTRY
  const command = entry
    ? { file: process.execPath, args: [entry] }
    : resolveCliBridgeCommand({ PATH: '' })
  assert.ok(command)
  const logPath = join(root, 'bridge.log')
  const log = openSync(logPath, 'a')
  const bridge = spawn(command.file, [...command.args], {
    cwd: root,
    stdio: ['ignore', log, log],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      TMPDIR: tmpdir(),
      BRIDGE_HOST: '127.0.0.1',
      BRIDGE_PORT: String(port),
      BRIDGE_BACKENDS: 'claude',
      BRIDGE_DATA_DIR: join(root, 'bridge-data'),
      BRIDGE_TRACE: 'off',
      BRIDGE_INTERACTION_POLICY: 'unattended-allow',
      CLAUDE_BIN: bin,
    },
  })
  closeSync(log)
  const relay = createServer((incoming, outgoing) => {
    let raw = ''
    const forwarded = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (answer) => {
        if (incoming.method !== 'GET')
          process.stdout.write(
            `${flow} HTTP ${incoming.method} ${incoming.url} ${answer.statusCode} ${raw.slice(0, 700)}\n`,
          )
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(outgoing)
      },
    )
    forwarded.on('error', () => outgoing.destroy())
    incoming.on('data', (chunk) => {
      raw += chunk
    })
    incoming.pipe(forwarded)
  }).listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const relayed = (relay.address() as AddressInfo).port
  try {
    await withBridge(flow, workspace, logPath, `http://127.0.0.1:${relayed}`, run)
  } catch (error) {
    process.stdout.write(`${flow} FAILED ${(error as Error).stack}\n`)
    throw error
  } finally {
    const exited = once(bridge, 'exit')
    bridge.kill('SIGTERM')
    await Promise.race([exited, sleep(10_000).then(() => bridge.kill('SIGKILL'))])
    relay.closeAllConnections()
    relay.close()
    model.server.closeAllConnections()
    model.server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function withBridge(
  flow: string,
  workspace: string,
  logPath: string,
  endpoint: string,
  run: (lane: Lane) => Promise<void>,
): Promise<void> {
  const healthyBy = Date.now() + 30_000
  while (
    !(await fetch(`${endpoint}/health?ready=1`).then(
      (answer) => answer.ok,
      () => false,
    ))
  ) {
    if (Date.now() > healthyBy) throw new Error(readFileSync(logPath, 'utf8').slice(-3000))
    await sleep(100)
  }
  const connection: ConnectionRecord = {
    id: createConnectionId('connection-proof'),
    kind: 'cli-bridge',
    name: 'Local CLI Bridge',
    endpoint,
    providerOptions: { transport: 'local' },
    createdAt: NOW,
    updatedAt: NOW,
    lastHealth: { status: 'unknown' },
  }
  const { app } = await createDurableBraidApplication({
    path: join(workspace, 'braid.db'),
    workspaceRoot: workspace,
    credentialStore: new MemoryCredentialStore(),
    production: {
      profile: defineAgentProfile({
        name: 'Background job proof',
        harness: 'claude-code',
        model: { default: 'sonnet' },
      }),
      connections: [connection],
      connectionId: connection.id,
    },
    ids: new RandomIds(),
  })
  app.initialize(workspace)
  await app.whenDurable()
  await app.configuration.selectConnection({
    connection,
    operation: {
      id: createOperationId('operation-select-proof-bridge'),
      kind: 'connection-change',
      requestDigest: canonicalDigest({ command: 'select_connection', connectionId: connection.id }),
      status: 'acknowledged',
      target: { kind: 'connection', id: connection.id },
      result: { connectionId: connection.id },
      createdAt: NOW,
      updatedAt: NOW,
      acknowledgedAt: NOW,
    },
  })
  await app.whenDurable()
  const recording = new FlowRecording(flow, process.env.PROOF_CAPTURE_ROOT, 100, 34)
  const { terminal } = recording
  let operation = 0
  const view = new BraidTerminalApp({
    controller: createApplicationUiController(app),
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: '/workspace',
    nextOperationId: () => `operation-proof-${++operation}`,
  })
  const done = view.start()
  const screen = () => terminal.getViewport().join('\n')
  const t0 = Date.now()
  const note = (line: string) =>
    process.stdout.write(`${flow} ${((Date.now() - t0) / 1000).toFixed(2).padStart(6)} ${line}\n`)
  const evidence = () =>
    `${screen()}\n${JSON.stringify(
      app.state().runs.map(({ id, status, error, terminalReason, providerSessionId }) => ({
        id,
        status,
        error,
        terminalReason,
        providerSessionId,
      })),
    )}\n${readFileSync(logPath, 'utf8').slice(-2000)}`
  // The Bridge also starts one to ask for the runner's slash commands; that one gets no message.
  const starts = () =>
    readdirSync(workspace).filter(
      (name) =>
        name.startsWith('stdin.') &&
        readFileSync(join(workspace, name), 'utf8').includes('"type":"user"'),
    ).length
  try {
    await run({
      app,
      recording,
      workspace,
      screen,
      note,
      starts,
      type: async (text) => {
        terminal.sendInput(text)
        await until('the typed text', () => view.editor.getText() === text, screen)
        terminal.sendInput('\r')
        note(`>>> types ${text}`)
      },
      see: async (text) => {
        await until(`"${text}" on the screen`, () => screen().includes(text), evidence)
        note(`sees ${text}; runs ${app.state().runs.map((item) => item.status)}; starts ${starts()}`)
      },
    })
  } finally {
    if (starts() > 0) note(`starts:\n${readFileSync(join(workspace, 'starts.log'), 'utf8')}`)
    for (const file of readdirSync(workspace).filter((name) => name.startsWith('stdin.')))
      note(
        `${file}: ${readFileSync(join(workspace, file), 'utf8')
          .split('\n')
          .map((line) => line.slice(0, 500))
          .join('\n')}`,
      )
    note(`runs ${JSON.stringify(app.state().runs.map((item) => [item.id, item.providerSessionId]))}`)
    view.stop()
    await done
    await Promise.race([app.close().catch(() => undefined), sleep(5_000)])
  }
}

test('control: two ordinary messages without a job', { timeout: 120_000 }, async () => {
  await withLane('proof-no-job', async (lane) => {
    await lane.type('START-NOTHING: MESSAGE-ONE')
    await lane.see('[answer to MESSAGE-ONE, remembers]')
    await until(
      'the end of the run',
      () => lane.app.state().runs[0]?.status === 'completed',
      lane.screen,
    )
    await lane.type('MESSAGE-TWO')
    await lane.see('[answer to MESSAGE-TWO, remembers]')
    await until(
      'the end of the next turn',
      () => lane.app.state().runs[1]?.status === 'completed',
      lane.screen,
    )
    await lane.type('MESSAGE-THREE')
    await lane.see('[answer to MESSAGE-THREE, remembers]')
  })
})

test('A: a message typed while the job runs is answered in the same session, and the woken turn runs its command', {
  timeout: 120_000,
}, async () => {
  await withLane('proof-short-job', async (lane) => {
    const ended = () => existsSync(join(lane.workspace, 'job-ended'))
    await lane.type('START-SHORT job, please.')
    await lane.see('[job started]')
    await sleep(500)
    await lane.recording.frame('job-started')
    await lane.type('MESSAGE-ONE while it runs.')
    await lane.see('[answer to MESSAGE-ONE, remembers]')
    assert.equal(ended(), false, 'the job had already ended')
    await lane.recording.frame('answered-while-the-job-runs')
    await lane.see('[woken turn done]')
    assert.ok(ended())
    assert.ok(existsSync(join(lane.workspace, 'woke')), 'the woken turn ran no command')
    await until(
      'the end of the run',
      () => lane.app.state().runs[0]?.status === 'completed',
      lane.screen,
    )
    await lane.type('MESSAGE-AFTER the job.')
    await lane.see('[answer to MESSAGE-AFTER, remembers]')
    await until(
      'the end of the next turn',
      () => lane.app.state().runs[1]?.status === 'completed',
      lane.screen,
    )
    await lane.recording.frame('the-woken-turn-and-the-next-message')
    await lane.recording.finish('A message while a job runs, real Claude Code')
    const runs = lane.app.state().runs
    assert.equal(runs.length, 2)
    assert.equal(runs[1]?.providerSessionId, runs[0]?.providerSessionId)
    assert.equal(lane.starts(), 1, 'a second Claude Code process got a message')
    // The finished turn shows each answer once.
    assert.equal(lane.screen().split('answer to MESSAGE-ONE').length, 2, lane.screen())
  })
})

test('C: two messages typed during a job that does not end are answered in order, and the job lives on', {
  timeout: 120_000,
}, async () => {
  await withLane('proof-endless-job', async (lane) => {
    await lane.type('START-FOREVER job, please.')
    await lane.see('[job started]')
    await lane.type('MESSAGE-ONE while it runs.')
    await lane.type('MESSAGE-TWO while it runs.')
    await lane.see('MESSAGE-ONE, remembers]')
    await lane.see('MESSAGE-TWO, remembers]')
    await sleep(17_000)
    await lane.recording.frame('both-answered')
    const text = lane.screen()
    assert.ok(text.indexOf('answer to MESSAGE-ONE') < text.indexOf('answer to MESSAGE-TWO'), text)
    const [run, ...others] = lane.app.state().runs
    assert.equal(others.length, 0)
    assert.ok(run !== undefined && isLiveRunStatus(run.status), `the run is ${run?.status}`)
    assert.equal(lane.app.state().queuedInputs.length, 0)
    assert.equal(existsSync(join(lane.workspace, 'job-ended')), false)
    assert.equal(lane.starts(), 1)
  })
})
