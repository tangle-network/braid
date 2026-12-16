// The release first-turn check's turn through `braid rpc`, and the attempts the turn that has to
// pass gets (scripts/release/first-turn.mjs). A test drives these against a runner that never
// answers (test/release-first-turn-stalled-runner.test.ts).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

export const TURN_ATTEMPTS = 2
const LANE_STATE_FILE = 'braid-state.json'
/** How long a turn may run, and how long `braid rpc` may take to answer one request. */
export const TURN_LIMITS = Object.freeze({ answerMs: 240_000, replyMs: 60_000 })

/** A project and a configuration naming `profile` and the Bridge at `endpoint`. */
export async function writeProject({ root, name, profile, endpoint }) {
  const configDirectory = join(root, `config-${name}`)
  const workspace = join(root, `project-${name}`)
  for (const directory of [configDirectory, workspace]) await mkdir(directory, { mode: 0o700 })
  const profilePath = join(configDirectory, 'profile.json')
  await writeFile(profilePath, JSON.stringify(profile), { mode: 0o600 })
  const now = new Date().toISOString()
  const configPath = join(configDirectory, 'config.json')
  await writeFile(
    configPath,
    JSON.stringify({
      format: 'braid-startup-config',
      schemaVersion: 2,
      profile: profilePath,
      connectionId: 'connection-first-turn-cli-bridge',
      connections: [
        {
          id: 'connection-first-turn-cli-bridge',
          kind: 'cli-bridge',
          name: 'Bundled local CLI Bridge',
          endpoint,
          providerOptions: { transport: 'local' },
          createdAt: now,
          updatedAt: now,
          lastHealth: { status: 'healthy', checkedAt: now },
        },
      ],
    }),
    { mode: 0o600 },
  )
  return { workspace, configPath }
}

/**
 * One `braid rpc` conversation: a marker prompt, and the run it started read to its end. `braid`
 * is the command that starts Braid, such as `[binary]`.
 */
export async function turn({
  braid,
  environment,
  workspace,
  configPath,
  keyPath,
  limits = TURN_LIMITS,
}) {
  const marker = `FIRST_TURN_${randomBytes(4).toString('hex').toUpperCase()}_OK`
  const [file, ...leading] = braid
  const child = spawn(
    file,
    [
      ...leading,
      'rpc',
      '--workspace',
      workspace,
      '--config',
      configPath,
      '--database-key-file',
      keyPath,
    ],
    { cwd: workspace, env: environment, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (data) => {
    stderr = (stderr + String(data)).slice(-6000)
  })
  const exited = new Promise((resolvePromise) =>
    child.once('exit', (code, signal) => resolvePromise({ code, signal })),
  )
  const frames = []
  const waiters = new Set()
  createInterface({ input: child.stdout }).on('line', (line) => {
    frames.push(JSON.parse(line))
    for (const waiter of waiters) waiter()
  })
  child.stdin.on('error', () => {})
  const send = (command, params, done, operationId) => {
    const requestId = `req-${randomUUID()}`
    child.stdin.write(
      `${JSON.stringify({ version: 1, requestId, command, ...(operationId ? { operationId } : {}), params })}\n`,
    )
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check)
        reject(new Error(`braid rpc gave no answer to ${command}; stderr: ${stderr}`))
      }, limits.replyMs)
      function check() {
        const frame = frames.find(
          (item) => item.requestId === requestId && (item.type === 'error' || done(item)),
        )
        if (!frame) return
        clearTimeout(timer)
        waiters.delete(check)
        if (frame.type === 'error')
          reject(new Error(`braid rpc ${command}: ${frame.code}: ${frame.message}`))
        else resolvePromise(frame)
      }
      waiters.add(check)
      check()
    })
  }
  const isState = (frame) => frame.type === 'state'
  const isAck = (frame) => frame.type === 'ack'
  try {
    const startedAt = Date.now()
    await send('initialize', { workspace, subscribe: false }, isState)
    const ready = await send('get_state', { projection: 'full' }, isState)
    const capability = ready.view.capabilities['run.send']
    assert.ok(capability?.available, `run.send is unavailable: ${JSON.stringify(capability)}`)
    const sent = await send(
      'send',
      {
        conversationId: ready.state.conversationId,
        branchId: ready.state.branchId,
        text: `Reply with exactly ${marker} and nothing else.`,
      },
      isAck,
      `op-${randomUUID()}`,
    )
    const runId = sent.runId
    assert.ok(runId, 'the send was acknowledged without a run id')
    let state
    let found
    const deadline = Date.now() + limits.answerMs
    while (Date.now() < deadline) {
      state = await send('get_state', { projection: 'full' }, isState)
      found = state.state.runs.find((item) => item.id === runId)
      if (
        found &&
        ['completed', 'failed', 'cancelled', 'unknown', 'waiting'].includes(found.status)
      )
        break
      await new Promise((done) => setTimeout(done, 500))
    }
    const answer = state.state.messages
      .filter((message) => message.runId === runId && message.role === 'assistant')
      .map((message) => message.text)
      .join('\n')
    // What a supervising program reads about this run, once Braid has written how it ended. A
    // failed run's cause can land a moment after its status, so a failure waits for it.
    const statePath = join(dirname(configPath), LANE_STATE_FILE)
    let laneState
    const stateDeadline = Date.now() + 15_000
    while (Date.now() < stateDeadline) {
      laneState = existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8')) : undefined
      const reported = laneState?.run?.id === runId ? laneState.run : undefined
      const settled =
        reported?.status === 'failed'
          ? typeof reported.reason === 'string'
          : reported !== undefined && reported.status !== 'running'
      if (settled) break
      await new Promise((done) => setTimeout(done, 250))
    }
    await send('shutdown', { mode: 'wait' }, isAck, `op-${randomUUID()}`)
    child.stdin.end()
    assert.deepEqual(await exited, { code: 0, signal: null }, 'braid rpc did not exit cleanly')
    return {
      runId,
      marker,
      answer,
      status: found?.status,
      error: found?.error,
      outcomeDetail: found?.outcomeDetail,
      laneState,
      stderr,
      turnMs: Date.now() - startedAt,
    }
  } finally {
    child.kill('SIGKILL')
  }
}

/**
 * The turn that has to pass. A packaging break fails every attempt the same way; the keyless
 * model is a free public service, so one refused or slow answer gets a second attempt, and the
 * record says so.
 */
export async function firstTurn({
  root,
  braid,
  environment,
  keyPath,
  endpoint,
  profile,
  attempts = TURN_ATTEMPTS,
  limits = TURN_LIMITS,
}) {
  const { workspace, configPath } = await writeProject({
    root,
    name: 'first-turn',
    profile,
    endpoint,
  })
  const failures = []
  let result
  for (let attempt = 1; attempt <= attempts && result === undefined; attempt++) {
    try {
      const done = await turn({ braid, environment, workspace, configPath, keyPath, limits })
      assert.equal(
        done.status,
        'completed',
        `the run ended ${done.status}: ${JSON.stringify(done.error ?? null)}; stderr: ${done.stderr}`,
      )
      assert.ok(
        done.answer.includes(done.marker),
        `the answer lacks the marker: ${done.answer.slice(0, 300)}`,
      )
      result = { runId: done.runId, status: done.status, markerEchoed: true, turnMs: done.turnMs }
    } catch (error) {
      failures.push(String(error?.message ?? error).slice(0, 2000))
      process.stderr.write(`first turn attempt ${attempt} failed: ${failures.at(-1)}\n`)
    }
  }
  return { result, failures }
}
