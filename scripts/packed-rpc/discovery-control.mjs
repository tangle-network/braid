#!/usr/bin/env node
// Live proof (braid-parity I4) through the packed binary's `braid rpc`: press a Discovery play on this host, attach
// it by run id, read its worker graph, steer one worker and cancel another, and settle the run. Every answer printed
// is Braid's acknowledgement carrying Runtime's own result. Needs only Node and an installed packed Braid.
// It runs when loaded, so it lives here and not in scripts/live-required, whose files the release gate imports.
//
//   node scripts/packed-rpc/discovery-control.mjs --binary <install>/dist/bin/braid.js --out DIR
//     (--run RUN | --play plays/<id>/play.md [--seat provider/model] [--needs COMMIT] [--set key=value]...)
//     [--actor LANE] [--pid-file F]
// A repeat press of a play needs --set change=<what this press changes>; disco refuses it otherwise.
//
// Writes DIR/session.cast (asciicast v2 of this transcript), DIR/rpc.jsonl (requests and replies) and
// DIR/summary.json. Neither the read nor the control handle reaches any of them; the run asserts that.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const sleep = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds))
const { values } = parseArgs({
  options: {
    binary: { type: 'string' },
    run: { type: 'string' },
    play: { type: 'string' },
    seat: { type: 'string' },
    needs: { type: 'string' },
    set: { type: 'string', multiple: true, default: [] },
    actor: { type: 'string', default: 'bp-disco' },
    out: { type: 'string' },
    'pid-file': { type: 'string' },
    'worker-wait-seconds': { type: 'string', default: '1800' },
  },
})
assert.ok(values.binary && values.out, 'Pass --binary and --out')
assert.ok(values.run || values.play, 'Pass --run or --play')
const binary = resolve(values.binary)
const out = resolve(values.out)
await mkdir(out, { recursive: true })

const started = Date.now()
const castEvents = []
const forbidden = []
const scrub = (text) => {
  for (const secret of forbidden)
    assert.ok(!text.includes(secret), 'A protected Runtime capability reached the proof evidence')
  return text
}
const say = (line) => {
  const text = `${scrub(line)}\n`
  const at = Number(((Date.now() - started) / 1_000).toFixed(3))
  castEvents.push([at, 'o', text.replace(/\n/gu, '\r\n')])
  process.stdout.write(text)
}
const stamp = () => new Date().toISOString().slice(11, 19)
const jsonLines = (text) =>
  text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })

async function disco(args) {
  say(`$ disco ${args.join(' ')}`)
  const child = spawn('disco', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) say(`  ${line}`)
  })
  const code = await new Promise((done) => child.on('close', done))
  for (const line of stdout.split('\n').filter(Boolean)) say(`  ${line}`)
  return { code, stdout }
}

// Press, unless the run already exists.
let runId = values.run
if (!runId) {
  const args = ['run', values.play]
  if (values.seat) args.push('--seat', values.seat)
  if (values.needs) args.push('--needs', values.needs)
  for (const setting of values.set) args.push('--set', setting)
  const press = await disco(args)
  assert.equal(press.code, 0, 'The press failed')
  runId = jsonLines(press.stdout).find((row) => typeof row?.runId === 'string')?.runId
  assert.ok(runId, 'The press printed no run id')
}
assert.match(runId, /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u)

// The packed install's own handle client, used only to learn which values must never reach the evidence.
const packageRoot = resolve(dirname(binary), '..', '..')
const handleClient = pathToFileURL(
  join(packageRoot, 'dist/adapters/runtime/discovery-run-handles.js'),
)
const { requestDiscoveryRunHandles } = await import(handleClient.href)
for (let attempt = 0; ; attempt += 1) {
  try {
    const handles = await requestDiscoveryRunHandles(runId)
    forbidden.push(handles.read.url, ...Object.values(handles.read.protectedHeaders))
    if (handles.control)
      forbidden.push(handles.control.url, ...Object.values(handles.control.headers))
    break
  } catch (error) {
    if (attempt > 360) throw error
    if (attempt % 12 === 0) say(`[${stamp()}] waiting for ${runId} to serve its Runtime handles`)
    await sleep(5_000)
  }
}

// One packed `braid rpc` process with a throwaway workspace and database key; it sends no model turn.
const root = await mkdtemp(join(tmpdir(), 'braid-discovery-proof-'))
const workspace = join(root, 'workspace')
const config = join(root, 'config.json')
const key = join(root, 'database.key')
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
const braid = spawn(
  process.execPath,
  [
    '--max-old-space-size=768',
    binary,
    'rpc',
    '--workspace',
    workspace,
    '--config',
    config,
    '--database-key-file',
    key,
  ],
  {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NO_COLOR: '1',
      NODE_NO_WARNINGS: '1',
      BRAID_STATE_PATH: join(root, 'state.sqlite'),
      XDG_DATA_HOME: join(root, 'data'),
      XDG_CONFIG_HOME: join(root, 'config'),
    },
  },
)
if (values['pid-file']) await writeFile(values['pid-file'], `${braid.pid}\n`)
let braidError = ''
braid.stderr.on('data', (chunk) => {
  braidError += chunk
})
const rpcLog = []
const waiting = new Map()
createInterface({ input: braid.stdout }).on('line', (line) => {
  rpcLog.push(scrub(line))
  const reply = JSON.parse(line)
  const pending = reply.requestId === undefined ? undefined : waiting.get(reply.requestId)
  if (!pending || !['error', 'ack', 'state'].includes(reply.type)) return
  // initialize answers ack and then state; wait for the state.
  if (pending.command === 'initialize' && reply.type === 'ack') return
  waiting.delete(reply.requestId)
  pending.done(reply)
})
let sequence = 0
const call = (command, params = {}, mutating = false) => {
  sequence += 1
  const requestId = `proof-${sequence}`
  const operationId = mutating
    ? `op-proof-${sequence}-${randomBytes(4).toString('hex')}`
    : undefined
  const request = {
    version: 1,
    requestId,
    ...(operationId ? { operationId } : {}),
    command,
    params,
  }
  rpcLog.push(JSON.stringify(request))
  const reply = new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`${command} got no reply`)), 120_000)
    waiting.set(requestId, {
      command,
      done: (value) => {
        clearTimeout(timer)
        done(value)
      },
    })
  })
  braid.stdin.write(`${JSON.stringify(request)}\n`)
  return reply
}
// refresh_supervision answers with the attached projection ({supervisors, workers, ...}); get_state carries neither.
const refreshSupervision = async () => {
  const reply = await call('refresh_supervision', { discoveryRunId: runId }, true)
  if (reply.type === 'error') say(`  ← error ${JSON.stringify(answer(reply))}`)
  return reply.type === 'ack' ? reply.result : { supervisors: [], workers: [] }
}
const discoveryOf = (current) =>
  current.supervisors.find((supervisor) => supervisor.discoveryRunId === runId)
const workersOf = (current, supervisor) =>
  supervisor === undefined
    ? []
    : current.workers.filter(
        (worker) => worker.supervisorId === supervisor.id && worker.role !== 'manager',
      )
const label = (worker) => worker.title ?? worker.runtimeId
// An ack carries the command's result; an error carries Braid's code and Runtime's reason at the top level.
const answer = (reply) =>
  reply.type === 'error' ? { code: reply.code, message: reply.message } : reply.result

const summary = { runId }
try {
  const init = await call('initialize', { workspace })
  assert.notEqual(init.type, 'error', JSON.stringify(init))
  say(`\n[${stamp()}] packed braid rpc (pid ${braid.pid})`)
  say(`→ refresh_supervision {"discoveryRunId":"${runId}"}`)
  let supervisor
  let live = []
  const deadline = Date.now() + Number(values['worker-wait-seconds']) * 1_000
  for (let poll = 0; ; poll += 1) {
    const current = await refreshSupervision()
    supervisor = discoveryOf(current)
    const workers = workersOf(current, supervisor)
    live = workers.filter((worker) => worker.status === 'running')
    if (live.length >= 2) break
    if (Date.now() > deadline) throw new Error('Two running workers never appeared')
    if (poll % 6 === 0) {
      const seen = workers.map((worker) => `${label(worker)}=${worker.status}`).join(', ')
      say(`[${stamp()}] ${supervisor?.title ?? 'not attached'}: ${seen || 'no workers yet'}`)
    }
    await sleep(5_000)
  }
  assert.equal(supervisor.remoteControl, true, 'The run handed over no control handle')

  const graph = await call('get_graph')
  say(`\n[${stamp()}] /graph: ${supervisor.title}, Runtime control handle attached`)
  for (const node of graph.result.nodes)
    say(`  ${'  '.repeat(node.depth)}${node.type.padEnd(10)} ${node.title}  [${node.status}]`)

  const [steered, cancelled] = live
  const text =
    'Operator note from Braid: start your next message with STEERED-BY-BRAID, then continue.'
  say(`\n[${stamp()}] → steer_worker ${label(steered)}: "${text}"`)
  const steer = await call(
    'steer_worker',
    { supervisorId: supervisor.id, workerId: steered.id, text },
    true,
  )
  say(`  ← ${steer.type} ${JSON.stringify(answer(steer))}`)
  summary.steer = { worker: steered.runtimeId, reply: steer.type, result: answer(steer) }

  say(`\n[${stamp()}] → cancel_worker ${label(cancelled)}`)
  const cancel = await call(
    'cancel_worker',
    {
      supervisorId: supervisor.id,
      workerId: cancelled.id,
      reason: 'bp-disco proof: cancel one node',
    },
    true,
  )
  say(`  ← ${cancel.type} ${JSON.stringify(answer(cancel))}`)
  summary.cancel = { worker: cancelled.runtimeId, reply: cancel.type, result: answer(cancel) }

  await sleep(5_000)
  const after = await refreshSupervision()
  say(`\n[${stamp()}] workers after:`)
  summary.after = workersOf(after, discoveryOf(after)).map((worker) => {
    say(`  ${label(worker)}  [${worker.status}]`)
    return { runtimeId: worker.runtimeId, status: worker.status }
  })
  assert.ok(scrub(JSON.stringify(after)).includes(runId))
  await call('shutdown', { mode: 'wait' }, true).catch(() => undefined)
} finally {
  braid.stdin.end()
  await Promise.race([new Promise((done) => braid.on('close', done)), sleep(10_000)])
  if (braid.exitCode === null) braid.kill()
  await rm(root, { recursive: true, force: true })
  if (braidError) await writeFile(join(out, 'braid.stderr'), scrub(braidError))
  await writeFile(join(out, 'rpc.jsonl'), `${rpcLog.map(scrub).join('\n')}\n`)
}

// Settle: the operator's choice ends the run; its unit settles and retires its boxes.
const reason = 'bp-disco proof recorded steer and cancel'
await disco(['cancel', runId, '--actor', values.actor, '--choice', '--reason', reason])
for (let wait = 0; wait < 120; wait += 1) {
  try {
    await requestDiscoveryRunHandles(runId)
  } catch {
    say(`[${stamp()}] ${runId}: its supervisor no longer serves handles (run ended)`)
    break
  }
  await sleep(5_000)
}
summary.delivered = summary.steer?.result?.effect
summary.cancelled = summary.cancel?.result?.effect
await writeFile(join(out, 'summary.json'), `${scrub(JSON.stringify(summary, null, 2))}\n`)
const header = {
  version: 2,
  width: 140,
  height: 40,
  timestamp: Math.floor(started / 1_000),
  title: `Braid attaches Discovery run ${runId}, steers one worker, cancels another`,
}
const cast = [header, ...castEvents].map((row) => JSON.stringify(row)).join('\n')
await writeFile(join(out, 'session.cast'), `${scrub(cast)}\n`)
say(JSON.stringify({ runId, out, delivered: summary.delivered, cancelled: summary.cancelled }))
