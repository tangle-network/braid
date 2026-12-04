import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  assertCancelBeforeSleepFinished,
  cancelBranchDuringSleep,
  cancelWhenSleepFileIsRunning,
  cancelWhenSleepSettled,
  failedProofEvidenceLine,
  promptForBranchB,
  sleepHoldOpen,
  sleepHoldWaitMs,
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

function cancelRuntime(inputs) {
  return {
    inputs,
    permissions: [],
    screen: () => 'type / for commands ·',
    async captureState() {
      return { view: { interactions: [] } }
    },
    input(value) {
      inputs.push(value)
    },
  }
}

test('branch B prompt writes a marker before sleep as its own step', () => {
  const prompt = promptForBranchB('MARKER', 180)
  const started = prompt.indexOf(
    'write exactly started and a newline to .braid-live/MARKER/sleep-started',
  )
  const sleep = prompt.indexOf('run sleep 180 as its own command')
  const finished = prompt.indexOf(
    'write exactly finished and a newline to .braid-live/MARKER/sleep-finished',
  )
  assert.ok(started >= 0 && sleep > started && finished > sleep)
})

test('a cancel after sleep ends fails the assertion', () => {
  assert.throws(
    () => assertCancelBeforeSleepFinished({ value: 'started\n' }, { value: 'finished\n' }),
    /cancel landed after sleep ended/u,
  )
})

test('a cancel sent after the sleep file is finished does not send Ctrl-C', async () => {
  const inputs = []
  const readFile = async (_client, _controlRef, path) =>
    path.endsWith('/sleep-finished') ? { value: 'finished\n' } : { value: 'started\n' }
  await assert.rejects(
    () => cancelWhenSleepFileIsRunning(cancelRuntime(inputs), {}, {}, 'MARKER', 1_000, readFile, 0),
    /cancel landed after sleep ended/u,
  )
  assert.deepEqual(inputs, [])
})

test('cancellation waits for the sleep start file, then sends Ctrl-C', async () => {
  const inputs = []
  let startedReads = 0
  const readFile = async (_client, _controlRef, path) => {
    if (path.endsWith('/sleep-finished')) return undefined
    startedReads += 1
    return startedReads === 1 ? undefined : { value: 'started\n' }
  }
  await cancelWhenSleepFileIsRunning(cancelRuntime(inputs), {}, {}, 'MARKER', 5_000, readFile, 0)
  assert.deepEqual(inputs, ['\u0003'])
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
