#!/usr/bin/env node
// Live proof (braid-parity I4): a Discovery run pressed on this host is attached by run id in the packed Braid
// terminal, one worker is steered and another cancelled, and each answer is Runtime's own acknowledgement.
// Usage: node scripts/live-required/discovery-control.mjs --run RUN_ID [--steer TITLE] [--cancel TITLE]
// BRAID_RELEASE_TARBALL selects a packed tarball; otherwise the checkout is packed. Writes a cast, screens and the
// recorded Braid state under artifacts/verification/discovery-control/<generation>/.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'
import { installPackedBraid } from '../packed-binary.mjs'

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
const { values } = parseArgs({
  options: {
    run: { type: 'string' },
    steer: { type: 'string' },
    cancel: { type: 'string' },
    columns: { type: 'string', default: '160' },
    rows: { type: 'string', default: '48' },
  },
})
assert.match(values.run ?? '', /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u, 'Name the live run with --run')
const runId = values.run
const columns = Number(values.columns)
const rows = Number(values.rows)
const repository = new URL('../../', import.meta.url).pathname
const generation = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}`
const outputRoot = join(repository, 'artifacts/verification/discovery-control', generation)
await mkdir(outputRoot, { recursive: true })
const packed = await installPackedBraid(repository)
// The proof reads the same handles Braid reads, only to prove none of them reaches the evidence.
const { requestDiscoveryRunHandles } = await import(
  pathToFileURL(join(packed.packageRoot, 'dist/adapters/runtime/discovery-run-handles.js')).href
)
const handles = await requestDiscoveryRunHandles(runId)
assert.ok(handles.control, 'The run has not handed over a control handle; is it live on this host?')
const forbidden = [
  handles.read.url,
  handles.control.url,
  ...Object.values(handles.read.protectedHeaders),
  ...Object.values(handles.control.headers),
]
const safeEvidence = (value) => {
  for (const secret of forbidden)
    assert.ok(!value.includes(secret), 'A protected Runtime capability reached the proof evidence')
  return value
}

const root = await mkdtemp(join(tmpdir(), 'braid-discovery-control-'))
const workspace = join(root, 'workspace')
const config = join(root, 'config.json')
const key = join(root, 'database.key')
const recordPath = join(outputRoot, 'state.json')
await mkdir(workspace)
await writeFile(key, randomBytes(32), { mode: 0o600 })
const now = new Date().toISOString()
await writeFile(
  config,
  JSON.stringify({
    format: 'braid-startup-config',
    schemaVersion: 2,
    profile: {
      name: 'Discovery observer',
      description: 'Attaches a Discovery run by id; no turn is sent',
      harness: 'pi',
      model: { default: 'openai/gpt-5' },
    },
    connectionId: 'connection-observer-unused',
    databaseKeyFile: key,
    connections: [
      {
        id: 'connection-observer-unused',
        kind: 'cli-bridge',
        name: 'No execution requested',
        endpoint: 'http://127.0.0.1:9',
        providerOptions: { transport: 'local' },
        createdAt: now,
        updatedAt: now,
        lastHealth: { status: 'unknown' },
      },
    ],
  }),
  { mode: 0o600 },
)

const emulator = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true })
const events = []
let output = ''
let exit
const started = performance.now()
const stamp = () => Number(((performance.now() - started) / 1_000).toFixed(6))
const child = pty.spawn(
  process.execPath,
  [
    packed.binary,
    '--workspace',
    workspace,
    '--config',
    config,
    '--database-key-file',
    key,
    '--record-state',
    recordPath,
  ],
  {
    cols: columns,
    rows,
    cwd: workspace,
    env: {
      ...process.env,
      TERM: 'xterm-256color',
      NODE_NO_WARNINGS: '1',
      BRAID_STATE_PATH: join(root, 'state.sqlite'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_CONFIG_HOME: join(root, 'config'),
    },
  },
)
const exited = new Promise((resolve) =>
  child.onExit((value) => {
    exit = value
    resolve(value)
  }),
)
child.onData((value) => {
  output += value
  events.push([stamp(), 'o', value])
  emulator.write(value)
})
const input = (value) => {
  events.push([stamp(), 'i', value])
  child.write(value)
}
const screen = () =>
  Array.from(
    { length: rows },
    (_, index) =>
      emulator.buffer.active
        .getLine(emulator.buffer.active.viewportY + index)
        ?.translateToString(true) ?? '',
  ).join('\n')
const waitFor = async (predicate, label, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (exit || Date.now() > deadline) {
      await writeFile(join(outputRoot, `failed-${label.replace(/\W+/gu, '-')}.txt`), safeEvidence(screen()))
      throw new Error(`Discovery control proof failed at ${label}`)
    }
    await sleep(50)
  }
}
const command = async (value) => {
  input(value)
  await sleep(150)
  input('\r')
}
const snapshot = async (name) => {
  await sleep(400)
  await writeFile(join(outputRoot, `${name}.txt`), safeEvidence(screen()))
}
const selectedRow = () =>
  screen()
    .split('\n')
    .find((line) => /^\W*›/u.test(line.replace(/^[│|\s]+/u, '')))
// Move the activity selection onto the row whose title names the worker.
const select = async (title) => {
  input('\u001b[H')
  for (let step = 0; step < 40; step += 1) {
    await sleep(250)
    if (selectedRow()?.includes(title)) return
    input('\u001b[B')
  }
  throw new Error(`No activity row named ${title}`)
}

try {
  await waitFor(() => screen().length > 0 && screen().includes('/'), 'startup')
  await sleep(1_500)
  await command(`/graph --discovery ${runId}`)
  await waitFor(() => screen().includes('conversation graph'), 'graph')
  await waitFor(() => screen().includes(`Discovery ${runId}`), 'discovery tree')
  await sleep(1_500)
  await snapshot('1-graph')
  input('\u001b')
  await sleep(300)
  if (screen().includes('conversation graph')) input('\u001b')
  await command('/activity')
  await waitFor(() => /activity/iu.test(screen()), 'activity')
  await sleep(1_000)
  await snapshot('2-activity')
  const workers = activityWorkers()
  const steerTitle = values.steer ?? workers[0]
  const cancelTitle = values.cancel ?? workers[1]
  assert.ok(steerTitle && cancelTitle, 'Name --steer and --cancel worker titles')
  await select(steerTitle)
  input('s')
  await sleep(500)
  input(`bp-disco steer proof ${generation}: report your current count in one line.`)
  await sleep(200)
  input('\r')
  await waitFor(() => /steering delivered/iu.test(screen()), 'steer acknowledged', 60_000)
  await snapshot('3-steered')
  await select(cancelTitle)
  input('x')
  await sleep(500)
  await snapshot('4-cancel-confirm')
  input('\r')
  await waitFor(() => /cancellation (cancelled|released)/iu.test(screen()), 'cancel acknowledged', 60_000)
  await snapshot('5-cancelled')
  input('\u001b')
  await sleep(300)
  await command('/quit')
  await Promise.race([
    exited,
    sleep(10_000).then(() => {
      throw new Error('Packed Braid did not quit cleanly')
    }),
  ])
  assert.equal(exit.exitCode, 0)
} finally {
  if (!exit) child.kill()
  await writeFile(
    join(outputRoot, 'session.cast'),
    safeEvidence(
      [
        JSON.stringify({
          version: 2,
          width: columns,
          height: rows,
          timestamp: Math.floor(Date.now() / 1_000),
          title: `Braid attaches Discovery run ${runId}, steers one worker and cancels another`,
          command: 'packed braid; /graph --discovery RUN; /activity s and x',
          env: { TERM: 'xterm-256color' },
        }),
        ...events.filter(([, kind]) => kind === 'o').map((event) => JSON.stringify(event)),
        '',
      ].join('\n'),
    ),
  )
  emulator.dispose()
  await packed.cleanup?.()
  await rm(root, { recursive: true, force: true })
}
const recorded = safeEvidence(await readFile(recordPath, 'utf8'))
const parsed = JSON.parse(recorded)
const supervisor = parsed.state.supervisors.find((record) => record.discoveryRunId === runId)
assert.ok(supervisor, 'Braid recorded the Discovery run by id')
assert.equal(supervisor.remoteControl, true)
assert.equal(parsed.state.runs.length, 0, 'The proof sends no provider turn')
process.stdout.write(`${JSON.stringify({ runId, outputRoot, steered: true, cancelled: true })}\n`)

function activityWorkers() {
  // Runtime's worker labels as Braid shows them, read from the activity screen in display order.
  const lines = screen().split('\n')
  return lines
    .map((line) => line.replace(/^[│|\s›]+/u, '').trim())
    .filter((line) => /running/u.test(line))
    .map((line) => line.split(/\s{2,}|·/u)[0].trim())
    .filter((title) => title.length > 0 && !title.startsWith('Discovery'))
}
