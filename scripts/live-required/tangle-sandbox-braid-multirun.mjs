import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AgentExactRunControlRefSchema } from '@tangle-network/agent-interface'
import { Sandbox } from '@tangle-network/sandbox'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'
import { readFreshStateFrame, stateFrameVersion } from '../interface-state-frame.mjs'
import {
  processTreeEnvironment,
  terminateTrackedProcessTree,
  trackProcessTree,
  waitForTreeGone,
} from '../live-bridge/process-tree.mjs'
import { pause } from '../live-demo/terminal.mjs'
import { countProtectedWork, observeOwnedSandbox, protectedSpan } from '../proof-tools.mjs'
import { liveEvidenceBindingFromEnvironment } from '../release/live-evidence-binding.mjs'
import { connectionConfiguration } from './configuration.mjs'
import { safeJson, safeMessage } from './contracts.mjs'
import { configEvidence, prepareReleaseSandboxWorkspace, resolveBinary } from './headless.mjs'
import { terminalText } from './interactive-terminal.mjs'
import { DEFAULT_TANGLE_ROUTER_MODEL } from './model-defaults.mjs'
import { MULTIRUN_PROOF_SCHEMA } from './multirun-contract.mjs'
import { presentSandbox } from './provider-observation.mjs'
import {
  cleanupRetainedResourceByControlRef,
  cleanupRetainedResourceByRunId,
  observeRetainedResource,
  readRetainedWorkspaceFile,
  retainedBox,
  settledUsage,
} from './tangle-sandbox-braid-stress.mjs'
import {
  argument,
  configurationEnvironment,
  positiveEnvironment,
  RELEASE_TEST_PURPOSE,
  withoutEnvironment,
} from './tangle-sandbox-braid-stress-support.mjs'
import {
  ACTIVITY_DOWN,
  ACTIVITY_UP,
  focusRunFromActivityBrowser,
  pasteAndSubmit,
  retryUntil,
  sendCancellationAfterActivityBrowserDismissal,
  settlePermissions,
  typeAndSubmit,
  waitForFrame,
} from './terminal-driver.mjs'
import { createTerminalOutputTracker, waitForTerminalQuiescence } from './terminal-quiescence.mjs'
import { renderedWorkStripCount } from './terminal-screen.mjs'
import { workspaceRequestFor } from './workspace-request.mjs'

const scriptPath = fileURLToPath(import.meta.url)
const repository = resolve(dirname(scriptPath), '../..')
const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_HOLD_SECONDS = 180
const DEFAULT_COLUMNS = 120
const DEFAULT_ROWS = 40
const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'aborted',
  'cancelled',
  'expired',
  'blocked',
  'unknown',
])
const SECRET_ENVIRONMENT_NAMES = [
  'BRAID_ANALYSIS_AUTH',
  'BRAID_ANALYSIS_API_KEY',
  'BRAID_ANALYSIS_BEARER',
  'BRAID_CLI_BRIDGE_AUTH',
  'BRAID_CLI_BRIDGE_BEARER',
  'BRAID_TANGLE_AUTH',
  'BRAID_TANGLE_API_KEY',
  'BRAID_TANGLE_BEARER',
  'BRAID_TANGLE_SANDBOX_AUTH',
  'BRAID_TANGLE_SANDBOX_API_KEY',
  'BRAID_TANGLE_SANDBOX_BEARER',
  'TANGLE_API_KEY',
]

export function sandboxConfiguration(environment) {
  return connectionConfiguration(configurationEnvironment(environment), {
    prefix: 'BRAID_TANGLE_SANDBOX',
    kind: 'tangle-sandbox',
    endpointNames: ['BRAID_TANGLE_ENDPOINT'],
    modelNames: ['BRAID_TANGLE_MODEL'],
    runnerNames: ['BRAID_TANGLE_RUNNER'],
    providerNames: ['BRAID_TANGLE_SANDBOX_PROVIDER'],
    modelProviderNames: ['BRAID_TANGLE_SANDBOX_MODEL_PROVIDER'],
    fallbackEndpoint: 'https://sandbox.tangle.tools',
    fallbackModel: DEFAULT_TANGLE_ROUTER_MODEL,
    fallbackRunner: 'opencode',
    fallbackModelProvider: 'tangle-router',
  })
}

function proofId() {
  return `braid-multirun-${Date.now()}-${randomUUID().replaceAll('-', '')}`
}

function markerFor(proof, label) {
  return `BRAID_MULTIRUN_${proof}_${label}`.toUpperCase()
}

function markerPathFor(marker) {
  return `.braid-live/${marker}/marker.txt`
}

export function promptFor(marker, holdSeconds) {
  return [
    RELEASE_TEST_PURPOSE,
    'It checks that two conversations can run at the same time and keep separate results.',
    'Use the current Tangle Sandbox working directory for every command in this turn.',
    `Write exactly ${marker} followed by a newline to ${markerPathFor(marker)}.`,
    `Read ${markerPathFor(marker)} and report the result before sleep as contents=${marker} on one line. Do not print the file contents as a bare line or code block.`,
    'Run git -C . rev-parse --is-inside-work-tree and print its result.',
    `Run sleep ${holdSeconds} before the final response, so the test can observe this run and the other conversation's run active at the same time.`,
    `After sleep, reply with exactly ${marker} on its own line.`,
  ].join(' ')
}

/** Distinct from branch A's hold, so a process check cannot match the other run. */
export const BRANCH_B_SLEEP_SECONDS = 187

export function sleepProcessProbe(seconds = BRANCH_B_SLEEP_SECONDS) {
  return `ps -eo pid=,etimes=,args= | grep '[s]leep ${seconds}$'`
}

/** Branch B runs a distinctive sleep. The sandbox process list is the signal, not a file the model must write. */
export function promptForBranchB(marker) {
  return [
    RELEASE_TEST_PURPOSE,
    'It checks that two conversations can run at the same time and keep separate results.',
    'Use the current Tangle Sandbox working directory for every command in this turn.',
    `Run sleep ${BRANCH_B_SLEEP_SECONDS} before the final response.`,
    `After sleep, reply with exactly ${marker} on its own line.`,
  ].join(' ')
}

export function terminalRecordPath(basePath, instance) {
  if (!Number.isSafeInteger(instance) || instance < 0) {
    throw new Error('Terminal record instance must be a non-negative safe integer')
  }
  return instance === 0 ? basePath : `${basePath}.restart-${instance}`
}

function normalizeScreen(screen) {
  return screen.replace(/\s+/gu, ' ').trim()
}

function createTerminal(
  binary,
  config,
  recordPath,
  columns = DEFAULT_COLUMNS,
  rows = DEFAULT_ROWS,
) {
  const terminal = new xterm.Terminal({
    cols: columns,
    rows,
    disableStdin: true,
    allowProposedApi: true,
  })
  const environment = {
    ...config.environment,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    BRAID_SHUTDOWN_MODE: 'cancel',
    NO_COLOR: '1',
    NODE_NO_WARNINGS: '1',
  }
  for (const name of SECRET_ENVIRONMENT_NAMES) delete environment[name]
  const tracked = processTreeEnvironment(environment)
  const child = pty.spawn(process.execPath, [binary, '--record-state', recordPath], {
    cwd: config.workspace,
    env: tracked.environment,
    name: 'xterm-256color',
    cols: columns,
    rows,
  })
  trackProcessTree(child, tracked.token)
  let output = ''
  let exited = false
  let exitResult
  const outputTracker = createTerminalOutputTracker({ quietIntervalMs: 100 })
  let lastFrame
  let lastFrameError
  let processCleanup
  const exitPromise = new Promise((resolveExit) => {
    child.onExit((result) => {
      exited = true
      exitResult = result
      resolveExit(result)
    })
  })
  child.onData((data) => {
    output += data
    outputTracker.observe(data, (settle) => terminal.write(data, settle))
  })
  const waitForStable = async (timeoutMs = 10_000) => {
    await waitForTerminalQuiescence(outputTracker, { timeoutMs, pause })
  }
  const captureState = async (timeoutMs = 10_000) => {
    // A live provider may never go quiet: signal the recorder after a short drain, not the phase timeout.
    await waitForStable(Math.min(timeoutMs, 1_000)).catch(() => undefined)
    if (exited)
      throw new Error(
        `Braid exited before semantic frame capture (${exitResult?.exitCode ?? 'unknown'})`,
      )
    const previousVersion = await stateFrameVersion(`${recordPath}.frame`)
    countProtectedWork('frameRequests')
    process.kill(child.pid, 'SIGUSR2')
    const deadline = performance.now() + timeoutMs
    for (;;) {
      try {
        const framePath = `${recordPath}.frame`
        const frame = await readFreshStateFrame(framePath, previousVersion)
        if (frame !== undefined) {
          lastFrame = frame
          lastFrameError = undefined
          return frame
        }
      } catch (error) {
        lastFrameError = safeMessage(error, config.environment)
      }
      if (performance.now() >= deadline) throw new Error('semantic terminal frame was not recorded')
      await pause(25)
    }
  }
  const close = async () => {
    if (exited) return { ...exitResult, processCleanup: await waitForTreeGone(child, 10_000) }
    for (let layer = 0; layer < 4; layer += 1) {
      child.write('\u001b')
      await pause(250)
      await waitForStable()
    }
    child.write('\u0003')
    const deadline = performance.now() + 10_000
    while (!normalizeScreen(terminalText(terminal)).includes('Ctrl+C again to quit')) {
      if (performance.now() >= deadline) throw new Error('safe quit prompt was not rendered')
      await pause(25)
    }
    child.write('\u0003')
    const result = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Braid did not exit')), 15_000)),
    ])
    processCleanup = await waitForTreeGone(child, 10_000)
    return { ...result, processCleanup }
  }
  const dispose = async () => {
    if (!exited) {
      const termination = await terminateTrackedProcessTree(child, {
        termTimeoutMs: 1_000,
        killTimeoutMs: 5_000,
      })
      processCleanup = termination.tree
    }
    processCleanup ??= await waitForTreeGone(child, 10_000)
    terminal.dispose()
    return processCleanup
  }
  return {
    child,
    columns,
    rows,
    input(value) {
      child.write(value)
    },
    get exited() {
      return exited
    },
    get output() {
      return output
    },
    get lastFrame() {
      return lastFrame
    },
    get lastFrameError() {
      return lastFrameError
    },
    screen: () => terminalText(terminal),
    snapshot: () => ({ screen: terminalText(terminal), outputBytes: Buffer.byteLength(output) }),
    /** Receipts for the permissions this terminal answered, in order. */
    permissions: [],
    waitForStable,
    captureState,
    close,
    dispose,
  }
}

/** Preserve the last terminal evidence when a live phase fails. */
export function terminalFailureEvidence(runtime) {
  return {
    ...runtime.snapshot(),
    exited: runtime.exited,
    outputTail: runtime.output.slice(-20_000),
    latestFrame: runtime.lastFrame ?? null,
    latestFrameError: runtime.lastFrameError ?? null,
  }
}

function exactControlRef(value, label) {
  const parsed = AgentExactRunControlRefSchema.safeParse(value)
  assert.ok(parsed.success, `${label} is not an exact provider control reference`)
  return parsed.data
}

function runFromFrame(frame, runId) {
  const stateRun = frame.state?.runs?.find((run) => run.id === runId)
  const viewRun = frame.view?.runs?.find((run) => run.id === runId)
  if (!stateRun || !viewRun) throw new Error(`frame omitted run ${runId}`)
  return { stateRun, viewRun }
}

function eventIdsForRun(frame, runId) {
  const activityIds = (frame?.view?.activity ?? [])
    .filter((item) => item.runId === runId && typeof item.sourceEventId === 'string')
    .map((item) => item.sourceEventId)
  const partIds = (frame?.view?.messages ?? [])
    .filter((message) => message.runId === runId)
    .flatMap((message) => message.parts ?? [])
    .map((part) => part.sourceEventId)
    .filter((value) => typeof value === 'string')
  return [...activityIds, ...partIds]
}

function runStatus(frame, runId) {
  return runFromFrame(frame, runId).stateRun.status
}

function isActive(status) {
  return !TERMINAL_STATUSES.has(status)
}

// One provider event backs rows in several families (`event:`, `activity:`, `interaction:`), so a
// duplicate is one source event twice in one family or one message part list.
function eventKeysForRun(frame, runId) {
  const activityKeys = (frame?.view?.activity ?? [])
    .filter((item) => item.runId === runId && typeof item.sourceEventId === 'string')
    .map((item) => `${String(item.id).split(':')[0]}:${item.sourceEventId}`)
  const partKeys = (frame?.view?.messages ?? [])
    .filter((message) => message.runId === runId)
    .flatMap((message) => message.parts ?? [])
    .map((part) => part.sourceEventId)
    .filter((value) => typeof value === 'string')
    .map((value) => `part:${value}`)
  return [...activityKeys, ...partKeys]
}

function repeatedEventKeys(frame, runId) {
  const keys = eventKeysForRun(frame, runId)
  return keys.filter((key, index) => keys.indexOf(key) !== index)
}

function assertUniqueEventIds(frame, runId, phase) {
  const ids = eventIdsForRun(frame, runId)
  assert.ok(ids.length > 0, `${phase} did not expose provider event identities for ${runId}`)
  assert.deepEqual(
    repeatedEventKeys(frame, runId),
    [],
    `${phase} duplicated provider events for ${runId}`,
  )
  return [...new Set(ids)]
}

function identifiersForControl(controlRef) {
  return [
    { kind: 'provider-environment', id: controlRef.environmentId },
    { kind: 'provider-session', id: controlRef.sessionId },
    { kind: 'provider-execution', id: controlRef.executionId },
    { kind: 'provider-run', id: controlRef.runId },
  ]
}

/** With a baseline, the usage reading waits for the gauge to return to it (see settledUsage). */
async function accountSnapshot(client, phase, baseline) {
  const [identity, usage, resources] = await Promise.all([
    client.getIdentity(),
    baseline === undefined ? client.usage() : settledAccountUsage(client, phase, baseline),
    listBraidResources(client),
  ])
  const customerId = identity?.customerId
  const billingOwnerId = identity?.billingOwnerId
  assert.equal(typeof customerId, 'string', `${phase} account identity omitted customerId`)
  assert.equal(typeof billingOwnerId, 'string', `${phase} account identity omitted billingOwnerId`)
  const identityDigest = createHash('sha256')
    .update(`${customerId}:${billingOwnerId}`)
    .digest('hex')
  return {
    phase,
    identityDigest,
    usage: {
      activeSandboxes: usage.activeSandboxes ?? null,
      totalSandboxes: usage.totalSandboxes ?? null,
      computeMinutes: usage.computeMinutes ?? null,
      gpuSeconds: usage.gpuSeconds ?? null,
      gpuCostUsd: usage.gpuCostUsd ?? null,
    },
    resources,
  }
}

async function settledAccountUsage(client, phase, baseline) {
  const reading = await settledUsage(client, phase, baseline)
  if (reading.error !== undefined || reading.value === undefined)
    throw new Error(`${phase} account usage was unavailable`)
  return reading.value
}

async function listBraidResources(client) {
  const page = await client.list({ limit: 100, offset: 0 })
  assert.ok(Array.isArray(page), 'Sandbox list returned an invalid page')
  return page
    .filter((box) => box?.metadata?.owner === 'braid' && box.metadata?.lifecycle === 'retained')
    .map((box) => ({
      id: box.id,
      providerSessionId: box.metadata?.providerSessionId ?? null,
      displayName: box.metadata?.displayName ?? null,
      createdAt: box.createdAt ?? null,
    }))
}

async function remoteStatus(client, controlRef, expectedStatus, timeoutMs) {
  const box = await presentSandbox(client, controlRef.environmentId)
  assert.ok(box, `provider environment ${controlRef.environmentId} was not found`)
  const session = box.session(controlRef.sessionId)
  return retryUntil(
    `remote ${expectedStatus} status`,
    async () => {
      const status = await session.status()
      assert.equal(status.latestExecutionId, controlRef.executionId)
      assert.equal(status.runControlRef?.executionId, controlRef.executionId)
      return status.status === expectedStatus ? status : undefined
    },
    timeoutMs,
  )
}

async function writeArtifact(path, result, environment) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, `${safeJson(result, environment)}\n`, { mode: 0o600 })
}

async function publishProofEvidence(path, result, environment, passed) {
  await writeArtifact(path, result, environment)
  if (passed) return
  process.stdout.write(`${failedProofEvidenceLine(result, environment)}\n`)
}

export function frameRunIds(frame) {
  return (frame.view?.runs ?? []).map((run) => run.id)
}

function eventKind(event) {
  return event?.kind ?? event?.event?.kind ?? event?.type
}

function eventPayload(event) {
  if (event?.payload !== undefined) return event.payload
  if (event?.event?.payload !== undefined) return event.event.payload
  return event?.event ?? event
}

function eventRunId(event) {
  return event?.runId ?? eventPayload(event)?.runId
}

function eventOperationId(event) {
  const payload = eventPayload(event)
  return (
    event?.operationId ??
    payload?.operationId ??
    payload?.value?.operationId ??
    payload?.control?.operationId
  )
}

function eventControl(event) {
  const payload = eventPayload(event)
  if (typeof payload?.control === 'string') return payload.control
  return payload?.value?.control ?? payload?.control?.control
}

// The frame keeps 256 events. A cancel whose tool takes time to exit loses run.control there.
// The activity row for the same acknowledgement stays: the 03:45Z frame had
// activity:<run>:control.ack:local:cancel and no run.control event.
const CANCEL_RECORDS = new Set(['run.control.requested', 'run.control.acknowledged'])
function activityCancelAck(frame, runId) {
  return (frame?.view?.activity ?? []).find((item) => {
    return (
      item?.runId === runId &&
      item?.title === 'cancel' &&
      item?.detail === 'accepted' &&
      typeof item?.id === 'string' &&
      item.id.endsWith(':control.ack:local:cancel')
    )
  })
}

export function frameCancellationDispatch(frame, runId) {
  const event = (Array.isArray(frame?.events) ? frame.events : []).find((candidate) => {
    return (
      CANCEL_RECORDS.has(eventKind(candidate)) &&
      eventRunId(candidate) === runId &&
      eventControl(candidate) === 'cancel' &&
      typeof eventOperationId(candidate) === 'string' &&
      eventOperationId(candidate).length > 0
    )
  })
  if (event !== undefined) {
    return {
      eventKind: eventKind(event),
      control: eventControl(event),
      runId: eventRunId(event),
      operationId: eventOperationId(event),
      sequence: event?.sequence ?? event?.event?.sequence ?? null,
    }
  }
  const ack = activityCancelAck(frame, runId)
  if (ack === undefined) return undefined
  const operationId =
    typeof ack.sourceEventId === 'string' && ack.sourceEventId.length > 0
      ? ack.sourceEventId
      : ack.id
  return {
    eventKind: 'activity.control.ack',
    control: 'cancel',
    runId,
    operationId,
    sequence: null,
  }
}

function branchAStillThere(status) {
  return isActive(status) || status === 'completed'
}

export function cancellationDispatchVisible(frame, unaffectedRunId, targetRunId) {
  const dispatch = frameCancellationDispatch(frame, targetRunId)
  if (dispatch === undefined) return false
  const targetStatus = runStatus(frame, targetRunId)
  return (
    branchAStillThere(runStatus(frame, unaffectedRunId)) &&
    (isActive(targetStatus) || ['aborted', 'cancelled'].includes(targetStatus))
  )
}

export function branchBCancelSettled(frame, runAId, runBId, operationId) {
  if (frameCancellationDispatch(frame, runBId)?.operationId !== operationId) return false
  return (
    branchAStillThere(runStatus(frame, runAId)) &&
    ['aborted', 'cancelled'].includes(runStatus(frame, runBId))
  )
}

export function assertSuccessfulTerminalExit(exit, label) {
  assert.equal(exit?.exitCode, 0, `${label} Braid terminal process exited with a non-zero status`)
}

const STREAMED = new Set()
export function assertFrameHasConcurrentRuns(frame, runIds) {
  assert.equal(runIds.length, 2, 'concurrent proof requires exactly two run ids')
  for (const runId of runIds) {
    const { stateRun } = runFromFrame(frame, runId)
    assert.ok(isActive(stateRun.status), `run ${runId} is not active`)
    // Streamed once its events or transcript showed; the frame omits both when it is off screen.
    if (eventIdsForRun(frame, runId).length || assistantTranscriptForRun(frame, runId))
      STREAMED.add(runId)
    assert.ok(STREAMED.has(runId), `run ${runId} has no streamed events`)
  }
  const activeOwnership = frame.state?.activeRuns?.filter((entry) => runIds.includes(entry.runId))
  assert.equal(activeOwnership?.length, 2, 'frame did not expose two active run ownership records')
  const workStrip = frame.view?.workStrip?.filter((entry) => runIds.includes(entry.runId))
  assert.equal(workStrip?.length, 2, 'frame did not project both runs into the work strip')
  return true
}

function messagesForRun(frame, runId) {
  return (Array.isArray(frame?.state?.messages) ? frame.state.messages : []).filter(
    (message) => message?.runId === runId,
  )
}

export function assistantTranscriptForRun(frame, runId) {
  return messagesForRun(frame, runId)
    .filter((message) => message.role === 'assistant')
    .map((message) => (typeof message.text === 'string' ? message.text : ''))
    .filter((text) => text.length > 0)
    .join('\n')
}

export function exactTranscriptMarkerLineCount(frame, runId, marker) {
  if (typeof marker !== 'string' || marker.length === 0) return 0
  return assistantTranscriptForRun(frame, runId)
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .filter((line) => line === marker).length
}

/** Counts failed tool calls and results in the persisted state part vocabulary. */
export function failedToolPartCountForRun(frame, runId) {
  return messagesForRun(frame, runId)
    .flatMap((message) => (Array.isArray(message.parts) ? message.parts : []))
    .filter(
      (part) =>
        (part?.kind === 'tool-call' || part?.kind === 'tool-result') &&
        (part?.status === 'failed' || typeof part?.error === 'string'),
    ).length
}

const SLEEP_CANCEL_SETTLE_MS = 3_000
const SLEEP_HOLD_WAIT_MS = 600_000

/** The model finishes marker and git work before sleep, and that preamble can outlast one phase budget. */
export function sleepHoldWaitMs(phaseTimeoutMs) {
  return Math.max(phaseTimeoutMs, SLEEP_HOLD_WAIT_MS)
}

async function cancelBranchBDuringSleep(
  runtime,
  client,
  controlRef,
  runAId,
  runBId,
  phaseTimeoutMs,
) {
  let dispatch
  const elapsedMs = await cancelWhenSleepProcessIsRunning(
    runtime,
    client,
    controlRef,
    sleepHoldWaitMs(phaseTimeoutMs),
    readSleepProcess,
    async () => {
      const frame = await waitForFrame(
        runtime,
        'branch B cancellation dispatch',
        (candidate) => cancellationDispatchVisible(candidate, runAId, runBId),
        phaseTimeoutMs,
      )
      dispatch = frameCancellationDispatch(frame, runBId)
    },
  )
  return { dispatch, elapsedMs }
}

const NATURAL_EXIT_MARGIN_MS = 2_000

function sleepProcessRows(result, seconds) {
  const stdout = typeof result?.stdout === 'string' ? result.stdout : ''
  const pattern = new RegExp(`^(\\d+)\\s+(\\d+)\\s+sleep ${seconds}$`, 'u')
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.includes('grep'))
    .flatMap((line) => {
      const match = line.match(pattern)
      return match === null ? [] : [{ pid: Number(match[1]), elapsed: Number(match[2]) }]
    })
}

/** ps prints "pid etimes command". The grep pattern keeps the probe itself out of the list. */
export function sleepProcessRunning(result, seconds = BRANCH_B_SLEEP_SECONDS) {
  return sleepProcessRows(result, seconds).length > 0
}

export function sleepElapsedSeconds(result, seconds = BRANCH_B_SLEEP_SECONDS) {
  const rows = sleepProcessRows(result, seconds)
  if (rows.length === 0) return undefined
  return Math.min(...rows.map((row) => row.elapsed))
}

/** True when the process lived out the time it had left, so the exit is the sleep ending. */
export function sleepExitWasNatural(livedMs, remainingMs, marginMs = NATURAL_EXIT_MARGIN_MS) {
  return livedMs + marginMs >= remainingMs
}

export function assertCancelBeforeSleepWouldEnd(seenAt, now, sleepSeconds) {
  if (!(now - seenAt < sleepSeconds * 1_000)) {
    throw new Error('cancel landed after sleep ended')
  }
}

/** waiting, stopped, or the exact failure when sleep outlives its own duration. */
export function sleepCancelVerdict(running, now, sleepEndsAt) {
  if (!running) return 'stopped'
  if (now >= sleepEndsAt) return 'cancel did not stop the tool'
  return 'waiting'
}

async function readSleepProcess(client, controlRef) {
  const box = await retainedBox(client, controlRef, 'branch B sleep process')
  return box.exec(
    sleepProcessProbe(),
    controlRef?.sessionId === undefined ? undefined : { sessionId: controlRef.sessionId },
  )
}

/**
 * The state snapshot replaces a tool call with its result, so it never shows an in-flight sleep.
 * The retained sandbox process list does: cancel only while sleep 187 is alive.
 */
export async function cancelWhenSleepProcessIsRunning(
  runtime,
  client,
  controlRef,
  timeoutMs,
  check = readSleepProcess,
  onCancelled = () => {},
) {
  const deadline = performance.now() + timeoutMs
  let seenAt
  while (seenAt === undefined) {
    if (performance.now() > deadline) {
      throw new Error(`branch B sleep process timed out after ${timeoutMs}ms`)
    }
    await settlePermissions(runtime, timeoutMs)
    if (sleepProcessRunning(await check(client, controlRef))) seenAt = performance.now()
    else await pause(250)
  }
  const beforeCancel = await check(client, controlRef)
  if (!sleepProcessRunning(beforeCancel)) throw new Error('cancel landed after sleep ended')
  const elapsedSeconds = sleepElapsedSeconds(beforeCancel)
  if (elapsedSeconds === undefined) throw new Error('could not read the sleep lifetime')
  const remainingMs = Math.max(0, (BRANCH_B_SLEEP_SECONDS - elapsedSeconds) * 1_000)
  if (remainingMs <= NATURAL_EXIT_MARGIN_MS) throw new Error('cancel landed after sleep ended')
  await settlePermissions(runtime, timeoutMs)
  await sendCancellationAfterActivityBrowserDismissal(runtime, 'branch B', timeoutMs)
  const cancelledAt = performance.now()
  const sleepEndsAt = cancelledAt + remainingMs
  // The acknowledgement can take longer than the process takes to die. Watch the process
  // at the same time, and measure the lifetime from the moment the process disappears.
  let goneAt
  const exitWatch = (async () => {
    while (goneAt === undefined) {
      const verdict = sleepCancelVerdict(
        sleepProcessRunning(await check(client, controlRef)),
        performance.now(),
        sleepEndsAt,
      )
      if (verdict === 'cancel did not stop the tool') throw new Error(verdict)
      if (verdict === 'stopped') goneAt = performance.now()
      else await pause(250)
    }
    return goneAt
  })()
  const [exit, ack] = await Promise.all([
    exitWatch.then(
      (at) => ({ at }),
      (error) => ({ error }),
    ),
    Promise.resolve(onCancelled()).then(
      () => ({}),
      (error) => ({ error }),
    ),
  ])
  if (exit.error) throw exit.error
  if (ack.error) throw ack.error
  const livedMs = Math.round(exit.at - cancelledAt)
  if (sleepExitWasNatural(livedMs, remainingMs)) throw new Error('cancel did not stop the tool')
  console.log(`EVIDENCE SLEEP_CANCEL_MS ${livedMs}`)
  return livedMs
}

function mentionsSleepCommand(part, holdSeconds) {
  const toolName =
    typeof part?.toolName === 'string'
      ? part.toolName
      : typeof part?.name === 'string'
        ? part.name
        : ''
  const input = part?.input ?? part?.arguments
  const blob = `${toolName} ${typeof input === 'string' ? input : JSON.stringify(input ?? null)}`
  const flat = blob.replace(/["\\\s,[\]{}:]+/gu, ' ')
  return new RegExp(`(?:^| )sleep ${holdSeconds}(?: |$)`, 'u').test(` ${flat} `)
}

function transcriptMessages(frame) {
  return [
    ...(Array.isArray(frame?.state?.messages) ? frame.state.messages : []),
    ...(Array.isArray(frame?.view?.messages) ? frame.view.messages : []),
  ]
}

function sleepToolReturned(parts, callId) {
  return parts.some(
    (other) =>
      (other?.kind === 'tool-result' || other?.kind === 'result') &&
      other.callId === callId &&
      (other.status === 'complete' || other.status === 'completed' || other.status === 'failed'),
  )
}

/** The branch is inside the proof's sleep, and that tool call has not returned. */
export function sleepHoldOpen(frame, runId, holdSeconds) {
  if (!Number.isSafeInteger(holdSeconds) || holdSeconds < 1) return false
  return transcriptMessages(frame).some((message) => {
    if (message?.runId !== runId) return false
    const parts = Array.isArray(message?.parts) ? message.parts : []
    return parts.some((part) => {
      // The recorded frame projects a running call as kind "tool". Domain state uses "tool-call".
      if (part?.kind !== 'tool' && part?.kind !== 'tool-call') return false
      if (part.status !== 'running') return false
      if (!mentionsSleepCommand(part, holdSeconds)) return false
      if (typeof part.callId !== 'string') return true
      return !sleepToolReturned(parts, part.callId)
    })
  })
}

/**
 * Cancel only after the sleep tool has been running long enough for the model fetch that emitted
 * it to finish. Cutting that fetch is what leaves the Router holding the generation's maximum.
 */
export function cancelWhenSleepSettled(seenAt, now, frame, runId, holdSeconds, settleMs) {
  if (!isActive(runStatus(frame, runId)) || !sleepHoldOpen(frame, runId, holdSeconds)) {
    return { ready: false, seenAt: undefined }
  }
  const openedAt = seenAt ?? now
  return { ready: now - openedAt >= settleMs, seenAt: openedAt }
}

export async function cancelBranchDuringSleep(
  runtime,
  runId,
  holdSeconds,
  label,
  timeoutMs,
  settleMs = SLEEP_CANCEL_SETTLE_MS,
) {
  let seenAt
  await waitForFrame(
    runtime,
    `${label} sleep hold`,
    (frame) => {
      const decision = cancelWhenSleepSettled(
        seenAt,
        performance.now(),
        frame,
        runId,
        holdSeconds,
        settleMs,
      )
      seenAt = decision.seenAt
      return decision.ready
    },
    timeoutMs,
  )
  await settlePermissions(runtime, timeoutMs)
  await sendCancellationAfterActivityBrowserDismissal(runtime, label, timeoutMs)
}

export function assertBranchATranscript(frame, runId, marker) {
  const transcript = assistantTranscriptForRun(frame, runId)
  const transcriptMarkerLineCount = exactTranscriptMarkerLineCount(frame, runId, marker)
  const failedToolPartCount = failedToolPartCountForRun(frame, runId)
  assert.equal(
    transcriptMarkerLineCount,
    1,
    `branch A transcript must contain one exact marker line (bytes=${Buffer.byteLength(transcript)})`,
  )
  assert.equal(
    failedToolPartCount,
    0,
    `branch A transcript contains ${String(failedToolPartCount)} failed tool parts`,
  )
  return {
    marker,
    transcriptMarkerLineCount,
    transcriptMarkerMatched: true,
    transcriptBytes: Buffer.byteLength(transcript),
    failedToolPartCount,
  }
}

function execExitCode(result) {
  if (Number.isInteger(result?.exitCode)) return result.exitCode
  return Number.isInteger(result?.code) ? result.code : undefined
}

/** Reads branch A's marker file and Git state from the exact retained provider environment. */
export async function assertBranchAWorkspace(client, controlRef, marker) {
  const box = await retainedBox(client, controlRef, 'Branch A workspace proof')
  const expectedValue = `${marker}\n`
  const read = await readRetainedWorkspaceFile(client, controlRef, markerPathFor(marker), {
    label: 'Branch A workspace proof',
    box,
  })
  assert.equal(read.value, expectedValue, 'branch A provider file did not contain the exact marker')
  const git = await box.exec('git -C . rev-parse --is-inside-work-tree')
  const gitExitCode = execExitCode(git)
  assert.equal(gitExitCode, 0, 'branch A provider Git check exited unsuccessfully')
  const gitStdout = typeof git?.stdout === 'string' ? git.stdout.trim() : ''
  assert.equal(gitStdout, 'true', 'branch A provider Git check did not return true')
  return {
    providerEnvironmentId: read.environmentId,
    path: read.path,
    readValueJson: JSON.stringify(read.value),
    readValueBytesBase64: Buffer.from(read.value, 'utf8').toString('base64'),
    readMatched: read.value === expectedValue,
    gitExitCode,
    gitStdout,
    gitWorktree: gitStdout === 'true',
  }
}

/** One stdout line for a failed proof: phase timings and the last terminal frame, redacted. */
export function failedProofEvidenceLine(result, environment = process.env) {
  if (result?.status === 'passed') return ''
  const failure = result?.terminal?.phases?.failure
  return `PROOF_EVIDENCE ${safeJson(
    {
      status: result?.status ?? 'failed',
      error: result?.error ?? null,
      timings: result?.timings ?? {},
      phases: result?.phases ?? {},
      terminalFrame:
        failure === undefined || failure === null
          ? null
          : {
              screen: failure.screen ?? null,
              outputTail: failure.outputTail ?? null,
              latestFrame: failure.latestFrame ?? null,
              exited: failure.exited ?? null,
            },
    },
    environment,
  )}`
}

/** Evidence placeholder that keeps a failed proof explicit instead of omitting the fields. */
export function missingBranchAWorkspaceEvidence(marker) {
  return {
    marker,
    transcriptMarkerLineCount: 0,
    transcriptMarkerMatched: false,
    transcriptBytes: null,
    failedToolPartCount: null,
    providerEnvironmentId: null,
    path: markerPathFor(marker),
    readValueJson: null,
    readValueBytesBase64: null,
    readMatched: false,
    gitExitCode: null,
    gitStdout: null,
    gitWorktree: false,
  }
}

export async function runProof({
  targetRepository = process.env.BRAID_LIVE_REPOSITORY ?? repository,
  environment = process.env,
  outputPath: suppliedOutputPath,
  proofWindow,
  proofScope = 'multirun',
} = {}) {
  const startedAt = new Date().toISOString()
  const startedClock = performance.now()
  const timeoutMs = positiveEnvironment(
    environment,
    'BRAID_TANGLE_SANDBOX_MULTI_RUN_TIMEOUT_MS',
    DEFAULT_TIMEOUT_MS,
  )
  const holdSeconds = Math.max(
    20,
    Math.floor(
      positiveEnvironment(
        environment,
        'BRAID_TANGLE_SANDBOX_MULTI_RUN_HOLD_SECONDS',
        DEFAULT_HOLD_SECONDS,
      ),
    ),
  )
  const values = sandboxConfiguration(environment)
  const releaseBinding = liveEvidenceBindingFromEnvironment(environment)
  assert.equal(values.runner, 'opencode', 'multi-run proof uses the proven OpenCode harness')
  assert.ok(values.credentialValue, 'multi-run proof needs a raw Sandbox credential for cleanup')
  const proof = proofId()
  const markerA = markerFor(proof, 'A')
  const markerB = markerFor(proof, 'B')
  const outputPath =
    suppliedOutputPath ??
    argument('output') ??
    environment.BRAID_TANGLE_SANDBOX_MULTI_RUN_EVIDENCE ??
    environment.BRAID_LIVE_TANGLE_EVIDENCE ??
    join(
      targetRepository,
      'artifacts',
      'verification',
      'live',
      `tangle-sandbox-braid-multirun-production-${Date.now()}.json`,
    )
  const phases = {}
  const identifiers = []
  const terminalEvidence = {}
  const timings = {}
  const controls = new Map()
  const runIds = new Set()
  let config
  let client
  let runtime
  let restarted
  let firstFrame
  let secondFrame
  let focusAFrame
  let focusBFrame
  let cancelDispatch
  let cancelFrame
  let finalFrame
  let restartedFrame
  let branchATranscriptProof
  let branchAWorkspaceProof
  let runAId
  let runBId
  let proofError
  const cleanup = {
    resources: [],
    errors: [],
    exact: false,
    activeResourceDelta: null,
    accountStable: false,
  }
  let beforeAccount
  let afterAccount

  const phase = async (name, operation) => {
    const start = performance.now()
    try {
      const value = await protectedSpan(name, operation)
      phases[name] = { status: 'passed', elapsedMs: performance.now() - start }
      timings[name] = performance.now() - start
      return value
    } catch (error) {
      phases[name] = {
        status: 'failed',
        elapsedMs: performance.now() - start,
        error: safeMessage(error, environment),
      }
      timings[name] = performance.now() - start
      throw error
    }
  }

  try {
    client = observeOwnedSandbox(
      new Sandbox({ baseUrl: values.endpoint, apiKey: values.credentialValue }),
    )
    beforeAccount = await phase('account.before', () =>
      proofWindow === undefined
        ? accountSnapshot(client, 'before')
        : proofWindow.before(proofScope, async () => {
            const observed = await accountSnapshot(client, 'before')
            if (proofWindow.resourceBudget !== undefined)
              assert.equal(
                observed.usage.activeSandboxes,
                0,
                'Protected multirun before-census must be zero',
              )
            return observed
          }),
    )
    if (proofWindow?.resourceBudget !== undefined) {
      await proofWindow.reserve(proofScope, 2)
    }
    const binary = await phase('binary.resolve', () => resolveBinary(targetRepository, environment))
    config = await phase('workspace.prepare', () =>
      prepareReleaseSandboxWorkspace({
        repository: targetRepository,
        environment: withoutEnvironment(
          configurationEnvironment(environment),
          SECRET_ENVIRONMENT_NAMES,
        ),
        kind: values.kind,
        endpoint: values.endpoint,
        model: values.model,
        runner: values.runner,
        modelProvider: values.modelProvider,
        workspaceRequest: workspaceRequestFor(environment),
        providerOptions: {
          lifecycle: 'retained',
          idleTtlSeconds: 1_800,
        },
        credentialRef: values.credentialRef,
        credentialValue: values.credentialValue,
      }),
    )
    const recordPath = join(config.root, 'multirun-state.json')
    runtime = createTerminal(binary, config, terminalRecordPath(recordPath, 0))
    await phase('terminal.start', () =>
      retryUntil('Braid terminal startup', () => /Braid/iu.test(runtime.screen()), timeoutMs),
    )
    firstFrame = await runtime.captureState(timeoutMs)
    const firstConversation = firstFrame.state.conversationId
    const firstBranch = firstFrame.state.branchId
    await phase('branch-a.send', async () => {
      proofWindow?.assertAdmission()
      await pasteAndSubmit(runtime, promptFor(markerA, holdSeconds), timeoutMs)
      firstFrame = await waitForFrame(
        runtime,
        'branch A admission',
        (frame) =>
          frame.view.runs.length >= 1 &&
          frame.view.runs.some((run) => {
            if (run.conversationId !== firstConversation || !isActive(run.status)) return false
            try {
              exactControlRef(runFromFrame(frame, run.id).stateRun.controlRef, 'branch A control')
              return true
            } catch {
              return false
            }
          }),
        timeoutMs,
      )
    })
    const runAView = firstFrame.view.runs.find(
      (run) => run.conversationId === firstConversation && isActive(run.status),
    )
    assert.ok(runAView, 'branch A did not expose an active run')
    runAId = runAView.id
    runIds.add(runAId)
    const runARecord = runFromFrame(firstFrame, runAId)
    const controlA = exactControlRef(runARecord.stateRun.controlRef, 'branch A control')
    controls.set(runAId, controlA)
    proofWindow?.admitted(proofScope, runAId, controlA.environmentId)
    identifiers.push(...identifiersForControl(controlA))
    await phase('branch-a.stream', async () => {
      firstFrame = await waitForFrame(
        runtime,
        'branch A stream',
        (frame) => eventIdsForRun(frame, runAId).length > 0 && isActive(runStatus(frame, runAId)),
        timeoutMs,
      )
      assertUniqueEventIds(firstFrame, runAId, 'branch A stream')
    })
    await phase('conversation-b.create', async () => {
      await typeAndSubmit(runtime, `/new ${markerB} conversation`, timeoutMs)
      secondFrame = await waitForFrame(
        runtime,
        'conversation B creation',
        (frame) =>
          frame.view.conversations.length >= 2 && frame.state.conversationId !== firstConversation,
        timeoutMs,
      )
    })
    const secondConversation = secondFrame.state.conversationId
    const secondBranch = secondFrame.state.branchId
    assert.notEqual(
      secondConversation,
      firstConversation,
      'the proof did not create an independent conversation',
    )
    assert.notEqual(secondBranch, firstBranch, 'independent conversations reused the branch id')
    await phase('branch-b.send', async () => {
      proofWindow?.assertAdmission()
      await pasteAndSubmit(runtime, promptForBranchB(markerB), timeoutMs)
      secondFrame = await waitForFrame(
        runtime,
        'branch B admission',
        (frame) =>
          frame.view.runs.some((run) => {
            if (run.conversationId !== secondConversation || !isActive(run.status)) return false
            try {
              exactControlRef(runFromFrame(frame, run.id).stateRun.controlRef, 'branch B control')
              return true
            } catch {
              return false
            }
          }),
        timeoutMs,
      )
    })
    const runBView = secondFrame.view.runs.find(
      (run) => run.conversationId === secondConversation && isActive(run.status),
    )
    assert.ok(runBView, 'branch B did not expose an active run')
    runBId = runBView.id
    runIds.add(runBId)
    assert.notEqual(runAId, runBId, 'independent conversations reused the local run id')
    const runBRecord = runFromFrame(secondFrame, runBId)
    const controlB = exactControlRef(runBRecord.stateRun.controlRef, 'branch B control')
    controls.set(runBId, controlB)
    proofWindow?.admitted(proofScope, runBId, controlB.environmentId)
    identifiers.push(...identifiersForControl(controlB))
    await phase('concurrent.stream', async () => {
      secondFrame = await waitForFrame(
        runtime,
        'two concurrent streams',
        (frame) => {
          try {
            return (
              assertFrameHasConcurrentRuns(frame, [runAId, runBId]) &&
              renderedWorkStripCount(runtime.screen()) >= 2
            )
          } catch {
            return false
          }
        },
        timeoutMs,
      )
      assertUniqueEventIds(secondFrame, runAId, 'concurrent branch A')
      assertUniqueEventIds(secondFrame, runBId, 'concurrent branch B')
    })
    terminalEvidence.concurrent = runtime.snapshot()
    const focusedBefore = secondFrame.view.focusedRunId
    assert.equal(focusedBefore, runBId, 'newly admitted branch B was not foreground')
    await phase('focus-a', async () => {
      focusAFrame = await focusRunFromActivityBrowser(
        runtime,
        runAId,
        ACTIVITY_DOWN,
        'focus branch A',
        timeoutMs,
      )
      assertFrameHasConcurrentRuns(focusAFrame, [runAId, runBId])
      assert.ok(isActive(runStatus(focusAFrame, runAId)))
      assert.ok(isActive(runStatus(focusAFrame, runBId)))
    })
    terminalEvidence.focusA = runtime.snapshot()
    await phase('focus-b', async () => {
      focusBFrame = await focusRunFromActivityBrowser(
        runtime,
        runBId,
        ACTIVITY_UP,
        'focus branch B',
        timeoutMs,
      )
      assertFrameHasConcurrentRuns(focusBFrame, [runAId, runBId])
    })
    terminalEvidence.focusB = runtime.snapshot()
    await phase('cancel-b.dispatch', async () => {
      const cancel = await cancelBranchBDuringSleep(
        runtime,
        client,
        controlB,
        runAId,
        runBId,
        timeoutMs,
      )
      cancelDispatch = cancel.dispatch
      timings.sleepCancelMs = cancel.elapsedMs
      assert.ok(cancelDispatch, 'branch B cancellation did not persist its dispatch event')
      terminalEvidence.cancelDispatch = runtime.snapshot()
    })
    await phase('cancel-b', async () => {
      cancelFrame = await waitForFrame(
        runtime,
        'branch B cancellation',
        (frame) => branchBCancelSettled(frame, runAId, runBId, cancelDispatch?.operationId),
        timeoutMs,
      )
      assert.ok(branchAStillThere(runStatus(cancelFrame, runAId)), 'cancelling B stopped branch A')
      assertUniqueEventIds(cancelFrame, runAId, 'branch A after branch B cancellation')
      assertUniqueEventIds(cancelFrame, runBId, 'branch B cancellation')
    })
    terminalEvidence.cancel = runtime.snapshot()
    await phase('branch-a.complete', async () => {
      finalFrame = await waitForFrame(
        runtime,
        'branch A completion',
        (frame) =>
          runStatus(frame, runAId) === 'completed' &&
          ['aborted', 'cancelled'].includes(runStatus(frame, runBId)),
        timeoutMs,
      )
      const finalA = runFromFrame(finalFrame, runAId).viewRun
      assert.ok((finalA.contentBytes ?? 0) > 0, 'branch A completed without transcript content')
      // The frame lists messages for the focused branch only, so read A's transcript in focus.
      const transcriptFrame = await focusRunFromActivityBrowser(
        runtime,
        runAId,
        ACTIVITY_DOWN,
        'branch A transcript',
        timeoutMs,
      )
      branchATranscriptProof = assertBranchATranscript(transcriptFrame, runAId, markerA)
      // Restore B focus so restart replay compares against the same focused view as before.
      finalFrame = await focusRunFromActivityBrowser(
        runtime,
        runBId,
        ACTIVITY_UP,
        'branch B refocus',
        timeoutMs,
      )
      assertUniqueEventIds(finalFrame, runAId, 'branch A completion')
      assertUniqueEventIds(finalFrame, runBId, 'branch B terminal state')
    })
    await phase('branch-a.provider-proof', async () => {
      branchAWorkspaceProof = await assertBranchAWorkspace(client, controlA, markerA)
    })
    await phase('remote.status', async () => {
      await remoteStatus(client, controlA, 'completed', timeoutMs)
      await remoteStatus(client, controlB, 'cancelled', timeoutMs)
    })
    await phase('terminal.first.close', async () => {
      const exit = await runtime.close()
      assertSuccessfulTerminalExit(exit, 'first')
      await runtime.dispose()
    })
    terminalEvidence.final = runtime.snapshot()
    restarted = createTerminal(binary, config, terminalRecordPath(recordPath, 1))
    await phase('terminal.restart', () =>
      retryUntil('restarted Braid terminal', () => /Braid/iu.test(restarted.screen()), timeoutMs),
    )
    restartedFrame = await restarted.captureState(timeoutMs)
    await phase('replay.restart', async () => {
      assert.deepEqual(new Set(frameRunIds(restartedFrame)), new Set([runAId, runBId]))
      for (const runId of [runAId, runBId]) {
        const ids = assertUniqueEventIds(restartedFrame, runId, 'restart replay')
        const prior = new Set(eventIdsForRun(finalFrame, runId))
        assert.deepEqual(
          new Set(ids),
          prior,
          `restart replay changed event identities for ${runId}`,
        )
      }
      assert.equal(
        restartedFrame.state.runs.filter((run) => [runAId, runBId].includes(run.id)).length,
        2,
      )
    })
    terminalEvidence.restart = restarted.snapshot()
    await phase('terminal.restart.close', async () => {
      const exit = await restarted.close()
      assertSuccessfulTerminalExit(exit, 'restarted')
      await restarted.dispose()
    })
    await phase('provider.observe', async () => {
      await observeRetainedResource(client, controlA)
      await observeRetainedResource(client, controlB)
    })
  } catch (error) {
    proofError = error
    if (runtime !== undefined) terminalEvidence.failure = terminalFailureEvidence(runtime)
    if (restarted !== undefined)
      terminalEvidence.restartFailure = terminalFailureEvidence(restarted)
  }

  if (runtime !== undefined && !runtime.exited) {
    await runtime
      .dispose()
      .catch((error) =>
        cleanup.errors.push({ phase: 'terminal.dispose', error: safeMessage(error, environment) }),
      )
  }
  if (restarted !== undefined && !restarted.exited) {
    await restarted.dispose().catch((error) =>
      cleanup.errors.push({
        phase: 'terminal.restart.dispose',
        error: safeMessage(error, environment),
      }),
    )
  }

  for (const [runId, controlRef] of controls) {
    try {
      const result = await cleanupRetainedResourceByControlRef(client, controlRef)
      if (result.confirmed) proofWindow?.deleted(proofScope, controlRef.environmentId)
      cleanup.resources.push({
        runId,
        providerEnvironmentId: controlRef.environmentId,
        ...result,
      })
    } catch (error) {
      cleanup.errors.push({
        runId,
        providerEnvironmentId: controlRef.environmentId,
        error: safeMessage(error, environment),
      })
    }
  }
  if (client !== undefined) {
    const cleanedRunIds = new Set(cleanup.resources.map((resource) => resource.runId))
    const ownedRunIds = new Set([
      ...runIds,
      ...(runtime?.lastFrame === undefined ? [] : frameRunIds(runtime.lastFrame)),
    ])
    for (const runId of ownedRunIds) {
      if (cleanedRunIds.has(runId)) continue
      try {
        const result = await cleanupRetainedResourceByRunId(client, runId)
        cleanup.resources.push({ runId, ...result, recovered: true })
      } catch (error) {
        cleanup.errors.push({
          runId,
          phase: 'provider.exact-admission-cleanup',
          error: safeMessage(error, environment),
        })
      }
    }
  }
  proofWindow?.cleaned(
    proofScope,
    proofError === undefined &&
      cleanup.errors.length === 0 &&
      cleanup.resources.length === controls.size &&
      cleanup.resources.every((resource) => resource.confirmed === true),
  )
  if (client !== undefined) {
    try {
      const baseline = beforeAccount?.usage
      afterAccount =
        proofWindow === undefined
          ? await accountSnapshot(client, 'after', baseline)
          : await proofWindow.after(proofScope, () => accountSnapshot(client, 'after', baseline))
      cleanup.activeResourceDelta =
        beforeAccount === undefined || afterAccount === undefined
          ? null
          : afterAccount.usage.activeSandboxes - beforeAccount.usage.activeSandboxes
      cleanup.accountStable = afterAccount.identityDigest === beforeAccount?.identityDigest
      const baselineIds = new Set((beforeAccount?.resources ?? []).map((resource) => resource.id))
      assert.ok(
        !proofWindow || afterAccount.resources.every((resource) => baselineIds.has(resource.id)),
        'An unmatched retained Braid resource remained after exact owned cleanup',
      )
    } catch (error) {
      cleanup.errors.push({ phase: 'account.after', error: safeMessage(error, environment) })
    }
  }
  if (config !== undefined) {
    try {
      const workspaceCleanup = await config.cleanup()
      cleanup.workspace = workspaceCleanup
    } catch (error) {
      cleanup.errors.push({ phase: 'workspace.cleanup', error: safeMessage(error, environment) })
    }
  }
  cleanup.exact =
    cleanup.resources.length === controls.size &&
    cleanup.resources.every((resource) => resource.confirmed === true) &&
    cleanup.errors.length === 0 &&
    (proofWindow === undefined || cleanup.activeResourceDelta === 0) &&
    cleanup.accountStable === true &&
    cleanup.workspace?.credentialRemoved === true &&
    cleanup.workspace?.temporaryRootRemoved === true
  const publicCleanup = {
    ...cleanup,
    ...(cleanup.workspace === undefined
      ? {}
      : {
          workspace: {
            protectedStoreClean: cleanup.workspace.credentialRemoved === true,
            temporaryRootRemoved: cleanup.workspace.temporaryRootRemoved === true,
          },
        }),
  }
  const passed =
    proofError === undefined &&
    finalFrame !== undefined &&
    restartedFrame !== undefined &&
    cancelDispatch !== undefined &&
    controls.size === 2 &&
    cleanup.exact === true
  const completedAt = new Date().toISOString()
  const result = {
    schemaVersion: MULTIRUN_PROOF_SCHEMA,
    status: passed ? 'passed' : 'failed',
    ...(releaseBinding === undefined ? {} : { releaseBinding }),
    proofId: proof,
    startedAt,
    completedAt,
    elapsedMs: performance.now() - startedClock,
    config: config === undefined ? null : configEvidence(config),
    provider: {
      endpoint: values.endpoint,
      runner: values.runner,
      model: values.model,
      modelProvider: config?.profile.model.provider ?? values.modelProvider,
      lifecycle: 'retained',
      credentialConfigured: Boolean(values.credentialValue || values.credentialRef),
    },
    markers: { branchA: markerA, branchB: markerB },
    conversations: {
      first: {
        conversationId: firstFrame?.state?.conversationId ?? null,
        branchId: firstFrame?.state?.branchId ?? null,
      },
      second: {
        conversationId: secondFrame?.state?.conversationId ?? null,
        branchId: secondFrame?.state?.branchId ?? null,
      },
    },
    runs: [...runIds].map((runId) => {
      const frame = finalFrame ?? secondFrame
      const record = frame === undefined ? undefined : runFromFrame(frame, runId)
      const viewRun = record?.viewRun
      const controlRef = controls.get(runId)
      const events = frame === undefined ? [] : eventIdsForRun(frame, runId)
      return {
        runId,
        conversationId: viewRun?.conversationId ?? null,
        branchId: viewRun?.branchId ?? null,
        turnId: viewRun?.turnId ?? null,
        operationId: viewRun?.operationId ?? null,
        status: record?.stateRun?.status ?? null,
        provider: viewRun?.provider ?? null,
        runner: viewRun?.runner ?? null,
        model: viewRun?.model ?? null,
        localEnvironmentId: viewRun?.environmentId ?? null,
        providerEnvironmentId: controlRef?.environmentId ?? null,
        materializationDigest: viewRun?.materializationDigest ?? null,
        cursor: viewRun?.cursor ?? null,
        contentBytes: viewRun?.contentBytes ?? null,
        eventCount: events.length,
        eventIdsUnique: frame === undefined || repeatedEventKeys(frame, runId).length === 0,
        identifiers: controlRef === undefined ? [] : identifiersForControl(controlRef),
      }
    }),
    overlap: {
      activeRunCount:
        secondFrame?.state?.activeRuns?.filter((entry) => runIds.has(entry.runId)).length ?? 0,
      streamEventCounts: [runAId, runBId].map((runId) => ({
        runId,
        count: eventIdsForRun(secondFrame, runId).length,
      })),
      workStripCount:
        secondFrame?.view?.workStrip?.filter((entry) => runIds.has(entry.runId)).length ?? 0,
      renderedWorkStripCount: renderedWorkStripCount(terminalEvidence.concurrent?.screen ?? ''),
      independentConversations:
        firstFrame?.state?.conversationId !== secondFrame?.state?.conversationId,
    },
    workspace: {
      branchA: {
        ...missingBranchAWorkspaceEvidence(markerA),
        ...(branchATranscriptProof ?? {}),
        ...(branchAWorkspaceProof ?? {}),
      },
    },
    focus: {
      beforeRunId: secondFrame?.view?.focusedRunId ?? null,
      firstSwitchRunId: focusAFrame?.view?.focusedRunId ?? null,
      secondSwitchRunId: focusBFrame?.view?.focusedRunId ?? null,
      firstSwitchPreservedStatuses:
        focusAFrame === undefined
          ? false
          : [runAId, runBId].every((runId) => isActive(runStatus(focusAFrame, runId))),
      secondSwitchPreservedStatuses:
        focusBFrame === undefined
          ? false
          : [runAId, runBId].every((runId) => isActive(runStatus(focusBFrame, runId))),
    },
    cancellation: {
      dispatch: cancelDispatch ?? null,
      targetRunId: runBId ?? null,
      targetStatus:
        cancelFrame === undefined || runBId === undefined ? null : runStatus(cancelFrame, runBId),
      unaffectedRunId: runAId ?? null,
      unaffectedStatusAtAck:
        cancelFrame === undefined || runAId === undefined ? null : runStatus(cancelFrame, runAId),
      unaffectedFinalStatus:
        finalFrame === undefined || runAId === undefined ? null : runStatus(finalFrame, runAId),
    },
    replay: {
      restartedRunCount:
        restartedFrame === undefined
          ? 0
          : frameRunIds(restartedFrame).filter((runId) => runIds.has(runId)).length,
      noDuplicateEventIds:
        restartedFrame === undefined
          ? false
          : [...runIds].every((runId) => repeatedEventKeys(restartedFrame, runId).length === 0),
      eventSetsStable:
        finalFrame !== undefined &&
        restartedFrame !== undefined &&
        [...runIds].every(
          (runId) =>
            new Set(eventIdsForRun(finalFrame, runId)).size ===
            new Set(eventIdsForRun(restartedFrame, runId)).size,
        ),
    },
    terminal: {
      columns: DEFAULT_COLUMNS,
      rows: DEFAULT_ROWS,
      phases: terminalEvidence,
      permissions: [...(runtime?.permissions ?? []), ...(restarted?.permissions ?? [])],
    },
    identifiers,
    timings,
    phases,
    account: { before: beforeAccount ?? null, after: afterAccount ?? null },
    cleanup: publicCleanup,
    error: proofError === undefined ? null : safeMessage(proofError, environment),
  }
  await publishProofEvidence(outputPath, result, environment, passed)
  if (!passed) {
    const error =
      proofError ??
      new Error('multi-run live proof did not satisfy its cleanup or concurrency checks')
    error.artifactPath = outputPath
    throw error
  }
  return { ...result, artifactPath: outputPath }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === scriptPath) {
  try {
    const result = await runProof()
    process.stdout.write(
      `${safeJson({ status: result.status, artifactPath: result.artifactPath }, process.env)}\n`,
    )
  } catch (error) {
    process.stderr.write(`${safeMessage(error, process.env)}\n`)
    if (error?.artifactPath)
      process.stdout.write(
        `${safeJson({ status: 'failed', artifactPath: error.artifactPath }, process.env)}\n`,
      )
    process.exitCode = 1
  }
}
