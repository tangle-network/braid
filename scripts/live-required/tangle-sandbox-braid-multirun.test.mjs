import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { test } from 'node:test'

import {
  assertCancelBeforeSleepWouldEnd,
  branchBCancelSettled,
  BRANCH_B_SLEEP_SECONDS,
  cancellationDispatchVisible,
  frameCancellationDispatch,
  cancelBranchDuringSleep,
  cancelWhenSleepProcessIsRunning,
  cancelWhenSleepSettled,
  failedProofEvidenceLine,
  promptForBranchB,
  sleepHoldOpen,
  sleepHoldWaitMs,
  sleepCancelVerdict,
  sleepElapsedSeconds,
  sleepExitWasNatural,
  sleepProcessProbe,
  sleepProcessRunning,
} from './tangle-sandbox-braid-multirun.mjs'

const secret = `sk-${'a'.repeat(24)}`

test('a failed multi-run proof prints redacted phase timings and the last frame', () => {
  const line = failedProofEvidenceLine(
    {
      status: 'failed',
      error: 'branch A stream timed out after 300000ms',
      timings: { 'branch-a.stream': 300000 },
      phases: {
        'branch-a.send': { status: 'passed', elapsedMs: 1200 },
        'branch-a.stream': {
          status: 'failed',
          elapsedMs: 300000,
          error: 'branch A stream timed out after 300000ms',
        },
      },
      terminal: {
        phases: {
          failure: {
            screen: `token ${secret} on screen`,
            outputTail: `tail ${secret}`,
            latestFrame: { state: { runs: [{ status: 'running' }] } },
            exited: false,
          },
        },
      },
    },
    { TANGLE_API_KEY: secret },
  )
  assert.match(line, /^PROOF_EVIDENCE /u)
  const body = JSON.parse(line.slice('PROOF_EVIDENCE '.length))
  assert.equal(body.timings['branch-a.stream'], 300000)
  assert.equal(body.phases['branch-a.stream'].elapsedMs, 300000)
  assert.equal(body.phases['branch-a.stream'].status, 'failed')
  assert.match(body.terminalFrame.screen, /on screen/u)
  assert.equal(body.terminalFrame.latestFrame.state.runs[0].status, 'running')
  assert.equal(line.includes(secret), false)
})

test('a passed multi-run proof prints no failure evidence', () => {
  assert.equal(failedProofEvidenceLine({ status: 'passed' }, {}), '')
})

function runningFrame(runId, parts) {
  return {
    state: {
      runs: [{ id: runId, status: 'running' }],
      messages: [{ runId, role: 'assistant', parts }],
    },
    view: { runs: [{ id: runId, status: 'running' }], interactions: [] },
  }
}

function probeSleepProcess() {
  return new Promise((resolve, reject) => {
    execFile('sh', ['-c', sleepProcessProbe()], (error, stdout) => {
      if (error && error.code !== 1) {
        reject(error)
        return
      }
      resolve({ stdout: stdout ?? '' })
    })
  })
}

test('branch B asks for a sleep duration nothing else in the box uses', () => {
  const prompt = promptForBranchB('MARKER')
  assert.match(prompt, /Run sleep 187 before the final response/u)
  assert.equal(prompt.includes('sleep 180'), false)
  assert.equal(BRANCH_B_SLEEP_SECONDS, 187)
  assert.equal(sleepProcessProbe(), "ps -eo pid=,etimes=,args= | grep '[s]leep 187$'")
})

test('the sandbox probe sees a live sleep 187 and not a finished one', async () => {
  const children = [187, 180, 1870].map((seconds) =>
    spawn('sleep', [String(seconds)], { stdio: 'ignore' }),
  )
  const stop = (child) => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  const seen = async (pid) => {
    const deadline = Date.now() + 2_000
    let last = { stdout: '' }
    while (Date.now() < deadline) {
      last = await probeSleepProcess()
      if (new RegExp(`(?:^|\\s)${pid}(?:\\s|$)`, 'u').test(last.stdout)) return last
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return last
  }
  try {
    const live = await seen(children[0].pid)
    assert.match(live.stdout, new RegExp(`(?:^|\\s)${children[0].pid}(?:\\s|$)`, 'u'))
    assert.equal(live.stdout.includes(String(children[1].pid)), false)
    assert.equal(live.stdout.includes(String(children[2].pid)), false)
    assert.equal(sleepProcessRunning(live), true)
    assert.equal(typeof sleepElapsedSeconds(live), 'number')
    assert.ok(sleepElapsedSeconds(live) < 187)
    children[0].kill('SIGTERM')
    await new Promise((resolve) => children[0].once('exit', resolve))
    const gone = await probeSleepProcess()
    assert.equal(new RegExp(`(?:^|\\s)${children[0].pid}(?:\\s|$)`, 'u').test(gone.stdout), false)
    assert.equal(sleepProcessRunning(gone), false)
    assert.equal(sleepElapsedSeconds(gone), undefined)
  } finally {
    for (const child of children) stop(child)
  }
})

test('a cancel after the sleep duration fails the assertion', () => {
  assert.throws(
    () => assertCancelBeforeSleepWouldEnd(0, 187_000, 187),
    /cancel landed after sleep ended/u,
  )
  assert.doesNotThrow(() => assertCancelBeforeSleepWouldEnd(0, 1_000, 187))
})

function capturedRuns(runA, statusA, runB, statusB) {
  const run = (id, status) => ({ id, status })
  return {
    state: { runs: [run(runA, statusA), run(runB, statusB)] },
    view: { runs: [run(runA, statusA), run(runB, statusB)], activity: [] },
    events: [],
  }
}

test('the 03:45Z frame still shows the cancel after the event window drops it', () => {
  const runA = 'run-a'
  const runB = 'run-b'
  const frame = capturedRuns(runA, 'completed', runB, 'aborted')
  frame.view.activity.push({
    id: `activity:${runB}:control.ack:local:cancel`,
    kind: 'system',
    title: 'cancel',
    status: 'cancelled',
    detail: 'accepted',
    runId: runB,
    sourceEventId: 'evt-cancel-ack',
  })
  const dispatch = frameCancellationDispatch(frame, runB)
  assert.equal(dispatch?.operationId, 'evt-cancel-ack')
  assert.equal(cancellationDispatchVisible(frame, runA, runB), true)
  assert.equal(branchBCancelSettled(frame, runA, runB, 'evt-cancel-ack'), true)
})

test('the 03:12Z frame has no cancel acknowledgement yet', () => {
  const runA = 'run-a'
  const runB = 'run-b'
  const frame = capturedRuns(runA, 'waiting', runB, 'waiting')
  frame.events.push({
    kind: 'run.status.changed',
    runId: runB,
    payload: { runId: runB, status: 'streaming' },
  })
  assert.equal(frameCancellationDispatch(frame, runB), undefined)
  assert.equal(cancellationDispatchVisible(frame, runA, runB), false)
  assert.equal(branchBCancelSettled(frame, runA, runB, 'evt-cancel-ack'), false)
})

test('a slow acknowledgement is not the sleep lifetime', async () => {
  let probes = 0
  const check = async () => {
    probes += 1
    if (probes <= 2) return { stdout: '4242 4 sleep 187\n' }
    return { stdout: '' }
  }
  const runtime = {
    permissions: [],
    screen: () => 'type / for commands ·',
    async captureState() {
      return { view: { interactions: [] } }
    },
    input() {},
  }
  const started = performance.now()
  const elapsed = await cancelWhenSleepProcessIsRunning(
    runtime,
    {},
    {},
    5_000,
    check,
    () => new Promise((resolve) => setTimeout(resolve, 400)),
  )
  assert.ok(elapsed < 400)
  assert.ok(performance.now() - started >= 400)
})

test('a sleep that runs out its own time is not a cancel', () => {
  assert.equal(sleepExitWasNatural(2_000, 170_000), false)
  assert.equal(sleepExitWasNatural(169_000, 170_000), true)
  assert.equal(sleepExitWasNatural(0, 1_000), true)
})

test('a sleep still alive at its own end is a broken cancel', () => {
  const endsAt = 187_000
  assert.equal(sleepCancelVerdict(true, endsAt, endsAt), 'cancel did not stop the tool')
  assert.equal(sleepCancelVerdict(true, 2_000, endsAt), 'waiting')
  assert.equal(sleepCancelVerdict(false, 2_000, endsAt), 'stopped')
})

test('the sleep hold may outlast one phase budget', () => {
  assert.equal(sleepHoldWaitMs(300_000), 600_000)
  assert.equal(sleepHoldWaitMs(900_000), 900_000)
})

test('cancellation waits until the sleep tool is running and has settled', () => {
  const runId = 'run-b'
  const streaming = runningFrame(runId, [{ kind: 'reasoning', status: 'running', text: 'think' }])
  const pendingSleep = runningFrame(runId, [
    { kind: 'tool-call', status: 'pending', toolName: 'bash', input: { command: 'sleep 180' } },
  ])
  const wrongDuration = runningFrame(runId, [
    { kind: 'tool-call', status: 'running', toolName: 'bash', input: { command: 'sleep 1800' } },
  ])
  const sleeping = runningFrame(runId, [
    {
      kind: 'tool-call',
      status: 'running',
      toolName: 'bash',
      callId: 'call-sleep',
      input: { command: ['sleep', '180'] },
    },
  ])
  assert.equal(sleepHoldOpen(streaming, runId, 180), false)
  assert.equal(sleepHoldOpen(pendingSleep, runId, 180), false)
  assert.equal(sleepHoldOpen(wrongDuration, runId, 180), false)
  assert.equal(sleepHoldOpen(sleeping, runId, 180), true)
  const viewSleep = {
    state: { runs: [{ id: runId, status: 'running' }], messages: [] },
    view: {
      runs: [{ id: runId, status: 'running' }],
      messages: [
        {
          runId,
          role: 'assistant',
          parts: [
            {
              kind: 'tool',
              status: 'running',
              toolName: 'bash',
              callId: 'call-view',
              input: { command: 'sleep 180', timeout: 240000 },
            },
          ],
        },
      ],
    },
  }
  assert.equal(sleepHoldOpen(viewSleep, runId, 180), true)
  viewSleep.view.messages[0].parts.push({
    kind: 'result',
    status: 'complete',
    toolName: 'bash',
    callId: 'call-view',
    result: '(no output)',
  })
  assert.equal(sleepHoldOpen(viewSleep, runId, 180), false)
  assert.deepEqual(cancelWhenSleepSettled(undefined, 1_000, streaming, runId, 180, 3_000), {
    ready: false,
    seenAt: undefined,
  })
  const firstSight = cancelWhenSleepSettled(undefined, 5_000, sleeping, runId, 180, 3_000)
  assert.equal(firstSight.ready, false)
  assert.equal(firstSight.seenAt, 5_000)
  assert.equal(
    cancelWhenSleepSettled(firstSight.seenAt, 7_999, sleeping, runId, 180, 3_000).ready,
    false,
  )
  assert.equal(
    cancelWhenSleepSettled(firstSight.seenAt, 8_000, sleeping, runId, 180, 3_000).ready,
    true,
  )
})

test('the proof does not cancel a branch until its sleep hold is open', async () => {
  const runId = 'run-b'
  const frames = [
    runningFrame(runId, [{ kind: 'reasoning', status: 'running', text: 'think' }]),
    runningFrame(runId, [
      {
        kind: 'tool-call',
        status: 'running',
        toolName: 'bash',
        input: { command: 'sleep 180' },
      },
    ]),
  ]
  const inputs = []
  let reads = 0
  const runtime = {
    inputs,
    permissions: [],
    screen: () => 'type / for commands ·',
    async captureState() {
      const frame = frames[Math.min(reads, frames.length - 1)]
      reads += 1
      return frame
    },
    input(value) {
      inputs.push({ reads, value })
    },
  }
  await cancelBranchDuringSleep(runtime, runId, 180, 'branch B', 2_000, 0)
  assert.deepEqual(
    inputs.map((entry) => entry.value),
    ['\u0003'],
  )
  assert.equal(inputs[0].reads, 3)
})
