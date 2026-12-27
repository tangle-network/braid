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
/**
 * How long a turn may run, how long `braid rpc` may take to answer one request, and how long a
 * cancel may take to end a run. The provider waits up to 30 s for the Bridge to confirm a cancel.
 */
export const TURN_LIMITS = Object.freeze({ answerMs: 240_000, replyMs: 60_000, cancelMs: 45_000 })
// The statuses after which a run holds nothing (src/app/run-status.ts `isTerminal`).
const ENDED = new Set([
  'completed',
  'failed',
  'aborted',
  'cancelled',
  'blocked',
  'expired',
  'unknown',
])
const seconds = (ms) => `${Math.round(ms / 1000)} s`
const pause = (ms) => new Promise((done) => setTimeout(done, ms))

/** What the check did to a run that had not ended by its deadline. */
function describeStop(stopped) {
  const late = `the run was still ${stopped.status} after ${seconds(stopped.afterMs)}`
  if (stopped.killed)
    return `${late}; ${stopped.killed.cause}, so the check killed braid rpc (pid ${stopped.killed.pid})`
  return `${late}; the check cancelled it through braid rpc (acknowledgement ${stopped.acknowledgement}) and it ended ${stopped.ended}`
}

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
 * is the command that starts Braid, such as `[binary]`. A run still going at its deadline is
 * cancelled through `braid rpc`, so the project's journal keeps no active run, and the turn throws
 * an error whose `stopped` says how the run was ended.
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
  const waiters = new Map()
  let runId
  let deltaBytes = 0
  let markerStreamed = false
  let tail = ''
  createInterface({ input: child.stdout }).on('line', (line) => {
    const frame = JSON.parse(line)
    if (frame.type === 'ack' && frame.command === 'send') runId = frame.runId
    const payload = frame.event?.payload
    if (
      frame.event?.kind === 'run.part.updated' &&
      runId &&
      payload.runId === runId &&
      payload.part?.kind === 'text' &&
      typeof payload.delta === 'string'
    ) {
      deltaBytes += Buffer.byteLength(payload.delta)
      const window = tail + payload.delta
      markerStreamed ||= window.includes(marker)
      tail = window.slice(1 - marker.length)
    }
    waiters.get(frame.requestId)?.(frame)
  })
  child.stdin.on('error', () => {})
  const send = (command, params, done, operationId, replyMs = limits.replyMs) => {
    const requestId = `req-${randomUUID()}`
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(requestId)
        const said = stderr.trim() === '' ? '' : `; stderr: ${stderr}`
        reject(new Error(`braid rpc gave no answer to ${command} in ${seconds(replyMs)}${said}`))
      }, replyMs)
      waiters.set(requestId, (frame) => {
        if (frame.type !== 'error' && !done(frame)) return
        clearTimeout(timer)
        waiters.delete(requestId)
        if (frame.type === 'error')
          reject(new Error(`braid rpc ${command}: ${frame.code}: ${frame.message}`))
        else resolvePromise(frame)
      })
      child.stdin.write(
        `${JSON.stringify({ version: 1, requestId, command, ...(operationId ? { operationId } : {}), params })}\n`,
      )
    })
  }
  const isState = (frame) => frame.type === 'state'
  const isAck = (frame) => frame.type === 'ack'
  let stopped
  try {
    const startedAt = Date.now()
    await send('initialize', { workspace, subscribe: true }, isState)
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
    runId = sent.runId
    assert.ok(runId, 'the send was acknowledged without a run id')
    const sentAt = Date.now()
    let state
    let found
    const read = async () => {
      state = await send('get_state', { projection: 'full' }, isState)
      found = state.state.runs.find((item) => item.id === runId)
    }
    // A run waiting on a question has nobody here to answer it, so it is stopped like a slow one.
    while (Date.now() < sentAt + limits.answerMs) {
      await read()
      if (ENDED.has(found?.status) || found?.status === 'waiting') break
      await pause(500)
    }
    if (!ENDED.has(found?.status)) {
      stopped = { status: found?.status ?? 'unknown to braid rpc', afterMs: Date.now() - sentAt }
      // Ended through Braid's own control, so a retry, or a person, finds the project free. A
      // cancel that gets no answer, or leaves the run going, leaves only ending braid rpc.
      const cancelDeadline = Date.now() + limits.cancelMs
      try {
        const cancelled = await send(
          'cancel',
          { runId, reason: 'the release first-turn check stops a turn past its deadline' },
          isAck,
          `op-${randomUUID()}`,
          limits.cancelMs,
        )
        stopped.acknowledgement = cancelled.outcome
        await read()
        while (!ENDED.has(found?.status)) {
          if (Date.now() >= cancelDeadline)
            throw new Error(
              `the run was still ${found?.status} ${seconds(limits.cancelMs)} after its cancel`,
            )
          await pause(250)
          await read()
        }
        stopped.ended = found.status
      } catch (error) {
        stopped.killed = { pid: child.pid, cause: String(error?.message ?? error).slice(0, 600) }
        child.kill('SIGKILL')
        await exited
      }
    }
    const answers = state.state.messages.filter(
      (message) => message.runId === runId && message.role === 'assistant',
    )
    // What a supervising program reads about this run, once Braid has written how it ended. A
    // failed run's cause can land a moment after its status, so a failure waits for it.
    const statePath = join(dirname(configPath), LANE_STATE_FILE)
    let laneState
    const stateDeadline = stopped?.killed ? 0 : Date.now() + 15_000
    do {
      laneState = existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8')) : undefined
      const reported = laneState?.run?.id === runId ? laneState.run : undefined
      const settled =
        reported?.status === 'failed'
          ? typeof reported.reason === 'string'
          : reported !== undefined && reported.status !== 'running'
      if (settled) break
      await pause(250)
    } while (Date.now() < stateDeadline)
    if (!stopped?.killed) {
      await send('shutdown', { mode: 'wait' }, isAck, `op-${randomUUID()}`)
      child.stdin.end()
      assert.deepEqual(await exited, { code: 0, signal: null }, 'braid rpc did not exit cleanly')
    }
    if (stopped) throw Object.assign(new Error(describeStop(stopped)), { told: true })
    return {
      runId,
      marker,
      markerEchoed: answers.some((message) => message.text.includes(marker)),
      answerBytes: answers.reduce((bytes, message) => bytes + Buffer.byteLength(message.text), 0),
      markerStreamed,
      deltaBytes,
      status: found?.status,
      error: found?.error,
      outcomeDetail: found?.outcomeDetail,
      laneState,
      turnMs: Date.now() - startedAt,
    }
  } catch (error) {
    // Whatever failed after a stop is told after it, with the run it concerns.
    const message = String(error?.message ?? error)
    const told = stopped === undefined || error?.told === true
    const failure = new Error(told ? message : `${describeStop(stopped)}; then ${message}`)
    throw Object.assign(failure, { runId, stopped })
  } finally {
    child.kill('SIGKILL')
  }
}

/**
 * The turn that has to pass. A packaging break fails every attempt the same way; the keyless
 * model is a free public service, so one refused or slow answer gets a second attempt, and the
 * record says so. Each attempt gets a project and a configuration of its own, so a retry passes
 * or fails on its own and never meets the run an earlier attempt left.
 */
export async function firstTurn({
  root,
  braid,
  environment,
  keyPath,
  endpoint,
  profile,
  verifyMarker,
  attempts = TURN_ATTEMPTS,
  limits = TURN_LIMITS,
}) {
  const failures = []
  const tried = []
  let result
  for (let attempt = 1; attempt <= attempts && result === undefined; attempt++) {
    const project = await writeProject({ root, name: `first-turn-${attempt}`, profile, endpoint })
    const record = { attempt, ...project }
    tried.push(record)
    try {
      const done = await turn({ braid, environment, keyPath, limits, ...project })
      record.runId = done.runId
      record.status = done.status
      assert.equal(
        done.status,
        'completed',
        `the run ended ${done.status} (${done.error ?? 'no error code'})`,
      )
      assert.ok(done.markerEchoed, `the answer lacks the marker (${done.answerBytes} bytes)`)
      if (verifyMarker) {
        verifyMarker(done.marker)
        assert.ok(done.markerStreamed, `the text deltas lack the marker (${done.deltaBytes} bytes)`)
      }
      result = { runId: done.runId, status: done.status, markerEchoed: true, turnMs: done.turnMs }
    } catch (error) {
      record.runId ??= error?.runId
      record.stopped = error?.stopped
      failures.push(String(error?.message ?? error).slice(0, 2000))
      process.stderr.write(`first turn attempt ${attempt} failed: ${failures.at(-1)}\n`)
    }
  }
  return { result, failures, tried }
}
