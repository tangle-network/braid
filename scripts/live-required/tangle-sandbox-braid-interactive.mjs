import { scriptedShell } from './scripted-prompt.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentExactRunControlRefSchema } from '@tangle-network/agent-interface'
import { Sandbox } from '@tangle-network/sandbox'
import { readFreshStateFrame, stateFrameVersion } from '../interface-state-frame.mjs'
import { sleep } from '../live-bridge/process.mjs'
import { runFromState, stateForRun } from '../live-bridge/protocol.mjs'
import { installPackedBraid } from '../packed-binary.mjs'
import { countProtectedWork, observeOwnedSandbox } from '../proof-tools.mjs'
import { connectionConfiguration } from './configuration.mjs'
import {
  EXIT_CODES,
  PROOF_OPERATIONS,
  proofInvocation,
  proofReceipt,
  protectedUnavailable,
  safeJson,
  safeMessage,
  scalarMeasurement,
} from './contracts.mjs'
import {
  configEvidence,
  initializedSession,
  prepareReleaseSandboxWorkspace,
  rpcRequest,
  rpcState,
} from './headless.mjs'
import {
  interactiveResourceName,
  isOwnedInteractiveResource,
  sameNameInteractiveResources,
} from './interactive-resource-ownership.mjs'
import { steerTurnsFromJournal, steerTwiceThroughBraid } from './interactive-steer.mjs'
import {
  assertInteractiveOwnedResourceCleanup,
  attemptCleanup,
  cleanupFailure,
  interactiveRetainedBox,
  interactiveStopProviderEvidence,
  releasedByStopCleanup,
} from './interactive-stop-evidence.mjs'
import {
  createPty,
  harnessCommand,
  occurrences,
  waitForValue,
  writeRecording,
} from './interactive-terminal.mjs'
import { RELEASE_SANDBOX_MODEL } from './model-defaults.mjs'
import {
  assertProviderObservationDeadline,
  createProviderObservationDeadline,
  observeSandboxInventory,
  presentSandbox,
  waitForProviderObservation,
} from './provider-observation.mjs'
import { runCloudInteractionProof } from './tangle-sandbox-braid-cloud-interaction.mjs'
import {
  accountIdentity,
  assertStableAccountIdentity,
  closeBraidWithProof,
  providerWorkspaceReadbackEvidence,
  publicAccountIdentityEvidence,
  singleRunSpendDisclosure,
  settledUsage,
  telemetryDisclosure,
  usage,
} from './tangle-sandbox-braid-stress.mjs'
import {
  argument,
  configurationEnvironment,
  isMissingWorkspaceFileError,
  positiveEnvironment,
  resourceDelta,
  sandboxWorkspaceRelativePath,
  sessionWorkspaceFilePath,
  withoutEnvironment,
} from './tangle-sandbox-braid-stress-support.mjs'
import { workspaceRequestFor } from './workspace-request.mjs'

const scriptPath = fileURLToPath(import.meta.url)
const repository = resolve(dirname(scriptPath), '../..')
/**
 * Every phase waits for an observed state, so this is a hang guard, set to the multirun proof's
 * 300 s phase guard. Release Live Evidence for 0.3.36 failed its first run with the native session
 * admitted and silent for 180 s and passed on its retry; no record shows why it was silent.
 */
const DEFAULT_TIMEOUT_MS = 300_000
/** How long a typed command may leave no file before the proof presses Enter once more. */
const READBACK_ENTER_AGAIN_MS = 15_000
/**
 * Braid's footer names the connection; a runner in front of it draws its own screen. The place,
 * "· cloud", is followed by the branch, or by padding when the run state on the right leaves the
 * branch no room (0.3.31 release evidence: "· cloud   waiting for you · /attach · input
 * unavailable"). Two spaces keep Braid's own "workspace · cloud sandbox" form out.
 */
export const BRAID_FOOTER = / · cloud(?: · | {2,}|$)/mu
const DEFAULT_IDLE_TTL_SECONDS = 1_800
const DEFAULT_PROCESS_EXIT_TIMEOUT_MS = 10_000
const DETACH = '\u001d'
const RUN_STATUS_AFTER_STOP = new Set(['aborted', 'cancelled'])
const CANCELLABLE_INTERACTIVE_RUN_STATUSES = new Set([
  'prepared',
  'starting',
  'running',
  'streaming',
  'waiting',
  'detached',
  'reconnecting',
  'cancelling',
])
const CONTROL_REF_FIELDS = Object.freeze([
  'provider',
  'environmentId',
  'sessionId',
  'executionId',
  'runId',
  'requestDigest',
])
const INTERACTIVE_PROOF_CHECKS = Object.freeze([
  'packed-binary',
  'interactive-command',
  'input',
  'detach',
  'reconnect',
  'terminal-resize',
  'same-local-run',
  'same-provider-control-ref',
  'sandbox-observed-before-stop',
  'stop-through-braid',
  'sandbox-observed-stopped',
  'exact-resource-cleanup',
  'process-exited-before-cleanup',
  'process-group-exited-before-cleanup',
  'provider-bound-input',
  'provider-bound-reconnect',
  'single-provider-execution',
  'exact-owned-resource-set-cleanup',
  'account-identity-stable',
  'active-resource-delta',
  'telemetry-complete',
  'spend-disclosed',
  'latency-observed',
  'cloud-question-retained',
  'cloud-process-reconnect',
  'cloud-response-acknowledged',
  'cloud-continued-once',
  'cloud-exact-resource-cleanup',
])
const SECRET_ENVIRONMENT_NAMES = [
  'BRAID_TANGLE_SANDBOX_AUTH',
  'BRAID_TANGLE_SANDBOX_API_KEY',
  'BRAID_TANGLE_SANDBOX_BEARER',
  'BRAID_TANGLE_SANDBOX_CLEANUP_API_KEY',
  'TANGLE_API_KEY',
]

export function sandboxConfiguration(environment) {
  return {
    ...connectionConfiguration(configurationEnvironment(environment), {
      prefix: 'BRAID_TANGLE_SANDBOX',
      kind: 'tangle-sandbox',
      endpointNames: ['BRAID_TANGLE_ENDPOINT'],
      modelNames: ['BRAID_TANGLE_MODEL'],
      runnerNames: [],
      providerNames: ['BRAID_TANGLE_SANDBOX_PROVIDER'],
      modelProviderNames: ['BRAID_TANGLE_SANDBOX_MODEL_PROVIDER'],
      fallbackEndpoint: 'https://sandbox.tangle.tools',
      fallbackModel: RELEASE_SANDBOX_MODEL,
      fallbackRunner: 'pi',
      fallbackModelProvider: 'tangle-router',
    }),
    // The canonical interaction and native terminal proofs use different runners.
    // LIVE-07 may set BRAID_TANGLE_SANDBOX_RUNNER=opencode for its own cohort.
    runner: 'pi',
  }
}

export function isCancellableInteractiveRunStatus(status) {
  return typeof status === 'string' && CANCELLABLE_INTERACTIVE_RUN_STATUSES.has(status)
}
export function stoppedRunFromState(response, runId) {
  if (!stateForRun(response, runId)) return undefined
  const run = runFromState(response.state, runId)
  return run !== undefined && RUN_STATUS_AFTER_STOP.has(run.status) ? run : undefined
}

export function interactiveProofCommandSequence(markers) {
  const input = markers.input ?? markers.inputSeed?.toUpperCase()
  const reconnect = markers.reconnect ?? markers.reconnectSeed?.toUpperCase()
  const proofId = markers.proofId ?? `interactive-${markers.outputSeed ?? 'proof'}`
  const inputPath = markers.inputPath ?? `.braid-live/${proofId}/native-input.txt`
  const reconnectPath = markers.reconnectPath ?? `.braid-live/${proofId}/native-reconnect.txt`
  return [
    `/interactive ${scriptedShell(`printf '%s\\n' ${shellLiteral(markers.outputSeed)} | tr '[:lower:]' '[:upper:]'`, 'pi')}`,
    interactiveShellMutationCommand(input, inputPath),
    DETACH,
    '/help',
    '/attach',
    interactiveShellMutationCommand(reconnect, reconnectPath),
    DETACH,
    '/help',
  ]
}

function shellLiteral(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`
}

function interactiveShellMutationCommand(value, path) {
  return `!!mkdir -p -- ${shellLiteral(dirname(path))} && printf '%s\\n' ${shellLiteral(value)} >> ${shellLiteral(path)}`
}

export function assertProviderBoundEvidence(evidence, label = 'provider-bound mutation') {
  assert.ok(evidence && typeof evidence === 'object', `${label} evidence is missing`)
  assert.equal(evidence.provider, 'tangle-sandbox', `${label} was not observed by the provider`)
  assert.equal(evidence.source, 'sandbox-workspace-read', `${label} lacks provider readback`)
  assert.equal(
    evidence.providerObserved ?? evidence.matched,
    true,
    `${label} was not provider-bound; local terminal echo is insufficient`,
  )
  assert.equal(evidence.localEchoOnly, false, `${label} relied on local terminal echo`)
  return evidence
}

export function assertInteractiveTelemetry(
  telemetry,
  spend,
  timing,
  environment = {},
  providerExecution = undefined,
) {
  assert.equal(
    telemetry?.completeDisclosure,
    true,
    'interactive telemetry disclosure is incomplete',
  )
  const fields = telemetry.fields ?? {}
  const missingTelemetry = Object.entries(fields)
    .filter(([, field]) => field?.status === 'missing' || field?.status === 'in-flight')
    .map(([name]) => name)
  assert.deepEqual(missingTelemetry, [], 'interactive telemetry contains missing fields')
  const rows = Array.isArray(spend?.rows) ? spend.rows : []
  assert.equal(rows.length, 1, 'interactive spend disclosure must contain one run')
  const missingSpend = rows.flatMap((row) =>
    ['tokens', 'cost', 'duration']
      .filter((name) => row?.[name]?.status === 'missing')
      .map((name) => `${row.label ?? 'run'}.${name}`),
  )
  assert.deepEqual(missingSpend, [], 'interactive spend disclosure contains missing fields')
  assert.equal(timing?.status, 'observed', 'interactive latency was not observed')
  assert.ok(
    Number.isFinite(timing?.milliseconds) && timing.milliseconds >= 0,
    'interactive latency is not a finite measurement',
  )
  // The Sandbox observer's session result is where Braid reads the terminal's cost at stop.
  if (environment.BRAID_TANGLE_SANDBOX_REQUIRE_OBSERVER === '1') {
    assert.equal(
      fields.tokens?.status,
      'observed',
      `Braid recorded no tokens for the terminal; the session result read beside the stop: ${JSON.stringify(providerExecution?.sessionResult ?? null)}`,
    )
  }
  return { complete: true }
}

/**
 * A readback that may press Enter once more: a composer that took the command but not its Enter
 * leaves the file absent and the runner idle, while a command that ran always writes it.
 */
function enterAgainOnce(runtime, label) {
  return { label, nudge: () => runtime.write('\r') }
}

export async function waitForProviderReadback(
  client,
  controlRef,
  localRunId,
  path,
  expectedValue,
  timeoutMs,
  labelOrRetry,
) {
  const { label, nudge } = typeof labelOrRetry === 'string' ? { label: labelOrRetry } : labelOrRetry
  const startedAt = Date.now()
  let nudged = false
  const deadline = createProviderObservationDeadline(label, timeoutMs)
  const box = await waitForProviderObservation(
    `${label} retained Sandbox`,
    () => interactiveRetainedBox(client, controlRef, localRunId, label),
    timeoutMs,
    { deadline },
  )
  const relativePath = sandboxWorkspaceRelativePath(path)
  const filePath = await sessionWorkspaceFilePath(box, controlRef, relativePath)
  const observation = await waitForProviderObservation(
    `${label} provider readback`,
    async () => {
      try {
        const value = await box.read(filePath)
        return value === expectedValue
          ? { environmentId: box.id, path: relativePath, value }
          : undefined
      } catch (error) {
        if (!isMissingWorkspaceFileError(error)) throw error
        if (nudge && !nudged && Date.now() - startedAt >= READBACK_ENTER_AGAIN_MS) {
          nudged = true
          nudge()
        }
        return undefined
      }
    },
    timeoutMs,
    { deadline },
  )
  return assertProviderBoundEvidence(
    providerWorkspaceReadbackEvidence(observation, expectedValue, `provider-bound ${label}`),
    label,
  )
}

/** Waits for the runner's answer, accepting its folder trust dialog on the way. */
async function waitForNativeAnswer(runtime, marker, rawCountBefore, timeoutMs) {
  try {
    return await waitForValue(
      'native interactive output',
      async () => {
        await runtime.answerWorkspaceTrust()
        if (/This action is unavailable with the selected connection/iu.test(runtime.screen))
          throw new Error(
            `native interactive command was unavailable: ${terminalDiagnostic(runtime)}`,
          )
        // Codex and OpenCode redraw only the cells that changed, so a streamed answer can reach
        // the raw output in pieces; the rendered screen holds it whole.
        return (
          occurrences(runtime.output, marker) > rawCountBefore || runtime.screen.includes(marker)
        )
      },
      timeoutMs,
    )
  } catch (error) {
    // The bare timeout names no cause; the screen shows whether the runner or Braid was waiting.
    if (/timed out after/u.test(String(error?.message)))
      throw new Error(`${error.message}: ${terminalDiagnostic(runtime)}`, { cause: error })
    throw error
  }
}

function terminalDiagnostic(runtime) {
  if (runtime === undefined) return 'terminal unavailable'
  const rows = runtime.screen
    .split('\n')
    .map((row) => row.trim())
    .filter((row) => row.length > 0)
    .slice(-8)
  return rows.length === 0 ? 'terminal screen empty' : rows.join(' | ').slice(-768)
}

function stateDiagnostic(frame) {
  const runs = Array.isArray(frame?.state?.runs) ? frame.state.runs : []
  return runs.map((run) => ({
    id: typeof run?.id === 'string' ? run.id : null,
    status: typeof run?.status === 'string' ? run.status : null,
    retainedAdmission: interactiveAdmissionPhase(frame, run?.id),
    controlRef: AgentExactRunControlRefSchema.safeParse(run?.controlRef).success,
  }))
}

export function interactiveMaterializationEvidence(record) {
  const runs = Array.isArray(record?.state?.runs) ? record.state.runs : []
  if (runs.length !== 1) return undefined
  const run = runs[0]
  const runId = typeof run?.id === 'string' && run.id.length > 0 ? run.id : undefined
  const phase = interactiveAdmissionPhase(record, runId)
  const materialized =
    phase === 'interactive_environment' ||
    phase === 'interactive_started' ||
    typeof run?.environmentId === 'string' ||
    typeof run?.controlRef?.environmentId === 'string'
  return {
    ...(runId === undefined ? {} : { runId }),
    phase,
    materialized,
    boundary: materialized
      ? 'provider-environment-identity'
      : phase === 'interactive_intent'
        ? 'before-interactive_environment'
        : 'unknown',
  }
}

async function observeInteractiveResource(
  client,
  controlRef,
  runId,
  { box: providedBox, deadline: providedDeadline, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const deadline =
    providedDeadline ??
    createProviderObservationDeadline('Interactive Sandbox observation', timeoutMs)
  const expectedName = interactiveResourceName(runId)
  const box =
    providedBox ??
    (await waitForProviderObservation(
      'Interactive Sandbox identity',
      () => interactiveRetainedBox(client, controlRef, runId, 'Interactive Sandbox observation'),
      timeoutMs,
      { deadline },
    ))
  if (box === null) {
    throw new Error(`Interactive Sandbox ${controlRef.environmentId} was not visible`)
  }
  if (!isOwnedInteractiveResource(box, expectedName)) {
    throw new Error(
      `Interactive Sandbox ${controlRef.environmentId} failed exact Braid ownership validation`,
    )
  }
  const matches = sameNameInteractiveResources(
    await observeSandboxInventory(client, {
      deadline,
      timeoutMs,
      label: 'Interactive Sandbox resource census',
    }),
    expectedName,
    (resource) => isOwnedInteractiveResource(resource, expectedName),
  )
  if (matches.length !== 1 || matches[0]?.id !== box.id) {
    throw new Error('Interactive Sandbox control identity did not match its owned resource census')
  }
  return {
    observed: true,
    id: box.id,
    name: expectedName,
    metadata: {
      owner: 'braid',
      lifecycle: 'retained',
      surface: 'interactive-agent',
    },
  }
}

async function cleanupInteractiveByRunId(
  client,
  materialization,
  { deadline: providedDeadline, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  const deadline =
    providedDeadline ?? createProviderObservationDeadline('Interactive Sandbox cleanup', timeoutMs)
  const runId = materialization?.runId
  const expectedName = interactiveResourceName(runId)
  const predicate = (resource) => isOwnedInteractiveResource(resource, expectedName)
  const listed = sameNameInteractiveResources(
    await observeSandboxInventory(client, {
      deadline,
      timeoutMs,
      label: 'Interactive Sandbox cleanup resource census',
    }),
    expectedName,
    predicate,
  )
  const deletions = []
  const removedIds = []
  for (const resource of listed) {
    const exact = await waitForProviderObservation(
      `Interactive Sandbox cleanup identity ${resource.id}`,
      () => presentSandbox(client, resource.id),
      timeoutMs,
      { deadline },
    )
    if (exact === null) {
      deletions.push({
        id: resource.id,
        observed: true,
        resolved: true,
        deleted: false,
        confirmed: true,
      })
      continue
    }
    if (!predicate(exact)) {
      throw new Error(
        `Interactive run-derived resource ${resource.id} failed exact ownership validation`,
      )
    }
    assertProviderObservationDeadline(
      deadline,
      `Interactive Sandbox deletion ${resource.id}`,
      'delete',
    )
    await exact.delete()
    assertProviderObservationDeadline(
      deadline,
      `Interactive Sandbox deletion ${resource.id}`,
      'delete',
    )
    const remaining = await waitForProviderObservation(
      `Interactive Sandbox deletion verification ${resource.id}`,
      () => presentSandbox(client, resource.id),
      timeoutMs,
      { deadline },
    )
    if (remaining !== null) {
      throw new Error(`Interactive run-derived resource ${resource.id} remained after delete`)
    }
    removedIds.push(resource.id)
    deletions.push({
      id: resource.id,
      observed: true,
      resolved: true,
      deleted: true,
      confirmed: true,
    })
  }
  const remaining = sameNameInteractiveResources(
    await observeSandboxInventory(client, {
      deadline,
      timeoutMs,
      label: 'Interactive Sandbox cleanup final census',
    }),
    expectedName,
    predicate,
  )
  if (remaining.length > 0) {
    throw new Error(
      `Interactive run-derived cleanup left ${String(remaining.length)} same-name Sandbox resources`,
    )
  }
  return {
    confirmed: true,
    mode: listed.length === 0 ? 'run-derived-absence' : 'run-derived-owned-resource-set',
    phase: materialization.phase,
    runId,
    expectedName,
    matchedCount: listed.length,
    observedIds: listed.map((resource) => resource.id),
    removedIds,
    deletions,
    remainingIds: [],
  }
}

async function captureStateFrame(runtime, recordPath, timeoutMs) {
  const framePath = `${recordPath}.frame`
  const previousVersion = await stateFrameVersion(framePath)
  process.kill(runtime.child.pid, 'SIGUSR2')
  return waitForValue(
    'atomic Braid interactive state frame',
    () => readFreshStateFrame(framePath, previousVersion),
    timeoutMs,
  )
}

async function proveTuiReturned(runtime, timeoutMs, label) {
  const before = runtime.output.length
  // A detach lands asynchronously: keys typed before Braid's footer is back reach the runner.
  await waitForValue(
    `${label} showed Braid's footer`,
    () => BRAID_FOOTER.test(runtime.screen),
    timeoutMs,
  )
  assert.equal(
    isBraidHelpSurfaceVisible(runtime.screen),
    false,
    `${label} started with the Braid help surface already open`,
  )
  await submitBraidCommand(runtime, '/help', timeoutMs)
  await waitForValue(
    `${label} returned to Braid`,
    () => isBraidHelpSurfaceVisible(runtime.screen),
    timeoutMs,
  )
  runtime.write('\u001b')
  await waitForValue(
    `${label} closed the Braid help surface`,
    () => !isBraidHelpSurfaceVisible(runtime.screen),
    timeoutMs,
  )
  return { outputBytes: runtime.output.length - before }
}

/**
 * Submits a Braid slash command the way a person types it: text first, Enter after it renders.
 * One `/help\r` write lets the slash-command autocomplete consume Enter, so the command never runs.
 */
export async function submitBraidCommand(runtime, command, timeoutMs) {
  if (typeof command !== 'string' || !command.startsWith('/') || /[\r\n]/u.test(command)) {
    throw new TypeError('Braid command must be one slash-command line without Enter')
  }
  const revision = runtime.terminalOutputRevision
  runtime.write(command)
  await runtime.waitForTerminalQuiescence(timeoutMs, revision)
  runtime.write('\r')
}

/** Detects the help panel without matching the permanent `type / for commands` footer. */
export function isBraidHelpSurfaceVisible(screen) {
  if (typeof screen !== 'string') throw new TypeError('Braid terminal screen must be a string')
  return /search:[^\S\r\n]+all commands/iu.test(screen)
}

function eventKind(event) {
  return event?.kind
}

function eventRunId(event) {
  return event?.payload?.runId
}

function assertOrderedRunEvents(events, runId, required) {
  let nextIndex = 0
  for (const kind of required) {
    const found = events.findIndex(
      (event, index) =>
        index >= nextIndex && eventKind(event) === kind && eventRunId(event) === runId,
    )
    assert.ok(found >= nextIndex, `interactive record omitted ordered ${kind}`)
    nextIndex = found + 1
  }
}

function exactControlRef(value, label) {
  const parsed = AgentExactRunControlRefSchema.safeParse(value)
  assert.ok(parsed.success, `${label} is not a valid exact Braid control reference`)
  return parsed.data
}

function assertControlRefsEqual(expected, actual, label) {
  const expectedRef = exactControlRef(expected, `${label} expected`)
  const actualRef = exactControlRef(actual, `${label} actual`)
  for (const field of CONTROL_REF_FIELDS) {
    assert.equal(actualRef[field], expectedRef[field], `${label}.${field} mismatch`)
  }
  return actualRef
}

function projectedRetainedAdmission(event) {
  if (eventKind(event) !== 'run.retained.admitted') return undefined
  const value = event?.payload?.value
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.kind !== 'run.retained.admitted' ||
    typeof value.runId !== 'string' ||
    value.runId.length === 0 ||
    event?.payload?.runId !== value.runId
  )
    return undefined
  const admission = value.admission
  return admission && typeof admission === 'object' ? admission : undefined
}

function interactiveAdmissions(record, runId) {
  const events = Array.isArray(record?.events) ? record.events : []
  return events.flatMap((event) => {
    const admission = projectedRetainedAdmission(event)
    if (admission === undefined) return []
    const admittedRunId = eventRunId(event)
    return admittedRunId === runId ? [admission] : []
  })
}

function interactiveAdmissionPhase(record, runId) {
  if (typeof runId !== 'string' || runId.length === 0) return null
  const projected = interactiveAdmissions(record, runId).at(-1)?.phase
  return typeof projected === 'string' ? projected : null
}

function interactiveAdmissionIdentity(record, run) {
  const admission = interactiveAdmissions(record, run?.id).findLast(
    (candidate) => candidate?.phase === 'interactive_started',
  )
  assert.equal(
    admission?.phase,
    'interactive_started',
    'interactive proof requires the canonical interactive_started admission phase',
  )
  const startedControlRef = exactControlRef(
    admission.ref?.run,
    'interactive_started admission control reference',
  )
  const controlRef = assertControlRefsEqual(
    run.controlRef,
    startedControlRef,
    'interactive admission control reference',
  )
  if (run.providerSessionId !== undefined) {
    assert.equal(
      startedControlRef.sessionId,
      run.providerSessionId,
      'interactive admission session differs from the stored provider session',
    )
  }
  return { admission, ref: { run: startedControlRef }, controlRef }
}

export function recoverInteractiveIdentity(record) {
  const runs = Array.isArray(record?.state?.runs) ? record.state.runs : []
  if (runs.length !== 1 || typeof runs[0]?.id !== 'string' || runs[0].id.length === 0)
    return undefined
  const run = runs[0]
  try {
    const { admission, ref, controlRef } = interactiveAdmissionIdentity(record, run)
    return {
      run,
      admission,
      ref,
      controlRef,
      eventKinds: (Array.isArray(record?.events) ? record.events : []).map(eventKind),
    }
  } catch {
    return undefined
  }
}

export async function waitForInteractiveIdentityFrame({ captureFrame, timeoutMs }) {
  assert.equal(
    typeof captureFrame,
    'function',
    'interactive identity polling requires captureFrame',
  )
  assert.ok(
    Number.isFinite(timeoutMs) && timeoutMs > 0,
    'interactive identity timeout must be positive',
  )
  const deadline = performance.now() + timeoutMs
  for (;;) {
    countProtectedWork('polls')
    const frame = await captureFrame()
    const identity = recoverInteractiveIdentity(frame)
    if (identity !== undefined) return { frame, identity }
    if (performance.now() >= deadline) {
      throw new Error(`retained interactive identity timed out after ${timeoutMs}ms`)
    }
    await sleep(50)
  }
}

/**
 * What Braid journaled from the Sandbox's observer stream for this run (C1): the transcript and
 * tool parts and the waiting state, read from the TUI record's semantic events. A Sandbox that
 * serves no observer stream leaves every count at zero.
 */
export function observerEvidence(events, runId) {
  const own = events.filter((event) => eventRunId(event) === runId)
  const parts = own
    .filter((event) => eventKind(event) === 'run.part.updated')
    .map((event) => event.payload?.part ?? {})
  const statuses = own
    .filter((event) => eventKind(event) === 'run.status.changed')
    .map((event) => event.payload?.value?.status ?? event.payload?.status)
  return {
    textParts: parts.filter((part) => part.kind === 'text').length,
    toolParts: parts.filter((part) => part.kind === 'tool').length,
    waiting: statuses.includes('waiting'),
  }
}

export function assertInteractiveRecord(record, environment = {}) {
  const runs = Array.isArray(record?.state?.runs) ? record.state.runs : []
  assert.equal(runs.length, 1, 'interactive proof must retain exactly one local run')
  const run = runs[0]
  const { controlRef } = interactiveAdmissionIdentity(record, run)
  assert.equal(controlRef.provider, 'tangle-sandbox')
  const events = Array.isArray(record?.events) ? record.events : []
  const kinds = events.map(eventKind)
  for (const required of ['run.control.requested', 'run.control.acknowledged', 'run.detached']) {
    assert.ok(kinds.includes(required), `interactive record omitted ${required}`)
  }
  assert.ok(kinds.includes('run.reconnecting'), 'interactive record omitted run.reconnecting')
  assertOrderedRunEvents(events, run.id, [
    'run.control.requested',
    'run.control.acknowledged',
    'run.detached',
    'run.reconnecting',
    'run.detached',
  ])
  assert.equal(run.status, 'detached', 'TUI must leave the retained run detached before stop')
  const observer = observerEvidence(events, run.id)
  if (environment.BRAID_TANGLE_SANDBOX_REQUIRE_OBSERVER === '1')
    assert.ok(
      observer.textParts > 0 && observer.waiting,
      `Braid journaled no observer transcript and waiting state: ${JSON.stringify(observer)}`,
    )
  return { run, controlRef, eventKinds: kinds, journal: { eventKinds: kinds, observer } }
}

export function assertStoppedTerminal(terminal) {
  if (terminal === null) return { terminal: null, stopped: true }
  assert.ok(terminal && typeof terminal === 'object', 'Sandbox terminal observation was invalid')
  assert.equal(terminal.isRunning, false, 'Sandbox terminal remained active after Braid stop')
  return { terminal, stopped: true }
}

export function interactiveStopOperationId(uuid = randomUUID()) {
  return `op-live-interactive-stop-${uuid}`
}

async function observeSandbox(
  client,
  controlRef,
  runId,
  timeoutMs,
  expectedRunning,
  expectedGeometry,
) {
  const deadline = createProviderObservationDeadline('interactive Sandbox observation', timeoutMs)
  const box = await waitForProviderObservation(
    'interactive Sandbox identity',
    () => interactiveRetainedBox(client, controlRef, runId, 'Interactive Sandbox observation'),
    timeoutMs,
    { deadline },
  )
  const resource = await waitForProviderObservation(
    'interactive Sandbox ownership',
    () => observeInteractiveResource(client, controlRef, runId, { box, deadline, timeoutMs }),
    timeoutMs,
    { deadline },
  )
  assert.equal(box.id, resource.id, 'Sandbox observation changed environment identity')
  assert.ok(box.terminals && typeof box.terminals.get === 'function')
  let terminal
  await waitForProviderObservation(
    expectedRunning ? 'retained interactive terminal' : 'stopped retained interactive terminal',
    async () => {
      terminal = await box.terminals.get(controlRef.sessionId)
      if (terminal !== null) assert.equal(terminal.sessionId, controlRef.sessionId)
      if (expectedRunning) {
        const ready =
          terminal?.isRunning === true &&
          (expectedGeometry === undefined ||
            (terminal.cols === expectedGeometry.cols && terminal.rows === expectedGeometry.rows))
        return ready ? terminal : undefined
      }
      return terminal === null || terminal?.isRunning === false ? terminal : undefined
    },
    timeoutMs,
    { deadline },
  )
  const stopped = expectedRunning ? undefined : assertStoppedTerminal(terminal)
  if (expectedGeometry !== undefined) {
    assert.equal(
      terminal?.cols,
      expectedGeometry.cols,
      'Sandbox terminal columns were not retained',
    )
    assert.equal(terminal?.rows, expectedGeometry.rows, 'Sandbox terminal rows were not retained')
  }
  let resourceSample
  let resourceSampleError
  try {
    if (typeof box.resourceUsage !== 'function') {
      resourceSample = undefined
    } else {
      const sample = await waitForProviderObservation(
        'interactive Sandbox resource usage',
        async () => ({ value: await box.resourceUsage() }),
        timeoutMs,
        { deadline },
      )
      resourceSample = sample.value
    }
  } catch (error) {
    resourceSampleError = safeMessage(error)
  }
  return {
    box,
    resource,
    terminal,
    resourceSample:
      resourceSample === undefined
        ? { status: 'missing' }
        : resourceSample === null
          ? { status: 'unavailable', value: null }
          : { status: 'observed', value: resourceSample },
    ...(resourceSampleError === undefined ? {} : { resourceSampleError }),
    ...(terminal === null
      ? {}
      : { geometry: { cols: terminal.cols ?? null, rows: terminal.rows ?? null } }),
    ...(stopped ?? {}),
  }
}

async function cleanupExactSandbox(client, identity, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const deadline = createProviderObservationDeadline('Interactive Sandbox cleanup', timeoutMs)
  const observed = await observeInteractiveResource(client, identity.controlRef, identity.run.id, {
    deadline,
    timeoutMs,
  })
  const cleanup = await cleanupInteractiveByRunId(
    client,
    {
      runId: identity.run.id,
      phase: 'interactive_started',
    },
    { deadline, timeoutMs },
  )
  return assertInteractiveOwnedResourceCleanup(cleanup, observed.id)
}

export function interactiveFailureMessages(error, environment = process.env) {
  const messages = []
  const seen = new Set()
  const visit = (candidate) => {
    if (candidate === null || (typeof candidate !== 'object' && typeof candidate !== 'function'))
      return
    if (seen.has(candidate)) return
    seen.add(candidate)
    messages.push(safeMessage(candidate, environment))
    if (candidate instanceof AggregateError) {
      for (const nested of candidate.errors) visit(nested)
    }
    visit(candidate.cause)
  }
  visit(error)
  return [...new Set(messages)]
}

function assertStopResultMatchesIdentity(stopResult, identity) {
  assert.ok(stopResult && typeof stopResult === 'object', 'Braid stop returned no result')
  const controlRef = assertControlRefsEqual(
    identity.controlRef,
    stopResult.controlRef,
    'Braid stop result control reference',
  )
  assert.ok(
    RUN_STATUS_AFTER_STOP.has(stopResult.run?.status),
    'Braid stop result did not prove a terminal stopped status',
  )
  assert.equal(
    stopResult.run?.id,
    identity.run.id,
    'Braid stop result returned a different local run',
  )
  return controlRef
}

/**
 * A failed proof still returns its Sandbox. When Braid's stop is unproven the proof fails, and the
 * retained Sandbox is deleted by its exact id anyway: on 2026-12-14 three runs whose first model
 * call was refused left three running Sandboxes (gate beelink2-edb1b0eca1c2424e87188fa292a97234).
 */
async function deleteAfterUnprovenStop(errors, client, deleteExact) {
  if (client === undefined) {
    errors.push(new Error('Sandbox observation client was unavailable; exact deletion was refused'))
    return undefined
  }
  const deleted = await attemptCleanup(
    errors,
    'exact Sandbox deletion after an unproven stop',
    deleteExact,
  )
  return deleted.ok ? deleted.value : undefined
}

export async function finalizeInteractiveProof({
  packed,
  config,
  runtime,
  recordPath,
  identity,
  materialization,
  client,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  exitTimeoutMs = DEFAULT_PROCESS_EXIT_TIMEOUT_MS,
  executionStarted = runtime !== undefined,
  stopped = false,
  stopResult,
  stop = ({ binary, targetConfig, runId, timeout }) =>
    stopThroughBraid(binary, targetConfig, runId, timeout),
  observe = (targetClient, controlRef, runId, timeout) =>
    observeSandbox(targetClient, controlRef, runId, timeout, false),
  cleanupSandbox = cleanupExactSandbox,
} = {}) {
  const errors = []
  let processExited = runtime === undefined || runtime.exited === true
  let processGroupExited =
    runtime === undefined ||
    (runtime.processCleanup?.supported === true && runtime.processCleanup.gone === true)
  if (runtime !== undefined && !processExited) {
    await attemptCleanup(errors, 'PTY process exit', () => runtime.forceClose(exitTimeoutMs))
    processExited = runtime.exited === true
    processGroupExited =
      runtime.processCleanup?.supported === true && runtime.processCleanup.gone === true
  }
  if (runtime !== undefined && processExited) {
    await attemptCleanup(errors, 'PTY terminal disposal', () => runtime.dispose?.())
  }
  if (runtime !== undefined && !processExited) {
    errors.push(new Error('PTY process did not exit; workspace cleanup was refused'))
  }
  if (runtime !== undefined && processExited && !processGroupExited) {
    const survivors = JSON.stringify(runtime.processCleanup?.survivors ?? [])
    errors.push(
      new Error(
        `PTY process group did not exit; workspace cleanup was refused; members ${survivors}`,
      ),
    )
  }

  let resolvedIdentity = identity
  const identityRecoveryErrors = []
  if (resolvedIdentity === undefined && executionStarted && recordPath !== undefined) {
    const recovered = await attemptCleanup(
      identityRecoveryErrors,
      'recorded Braid identity recovery',
      async () => {
        const record = JSON.parse(await readFile(recordPath, 'utf8'))
        const recoveredIdentity = recoverInteractiveIdentity(record)
        if (recoveredIdentity === undefined)
          throw new Error('recorded state did not contain one exact Braid run identity')
        return recoveredIdentity
      },
    )
    if (recovered.ok) resolvedIdentity = recovered.value
  }
  let providerMaterialization
  if (executionStarted && resolvedIdentity === undefined) {
    if (materialization?.runId !== undefined) {
      if (client === undefined) {
        errors.push(
          new Error(
            'Sandbox observation client was unavailable; run-derived absence could not be confirmed',
          ),
        )
      } else {
        const observed = await attemptCleanup(errors, 'run-derived Sandbox cleanup', () =>
          cleanupInteractiveByRunId(client, materialization, { timeoutMs }),
        )
        if (observed.ok) providerMaterialization = observed.value
      }
    } else {
      errors.push(new Error('Braid run identity was unavailable; exact cloud cleanup was refused'))
    }
  }
  if (resolvedIdentity === undefined && providerMaterialization === undefined) {
    errors.unshift(...identityRecoveryErrors)
  }

  let resolvedStop = stopResult
  let didStop = false
  if (resolvedIdentity !== undefined && resolvedStop !== undefined) {
    const verifiedStop = await attemptCleanup(errors, 'Braid stop identity', () =>
      assertStopResultMatchesIdentity(resolvedStop, resolvedIdentity),
    )
    didStop = verifiedStop.ok
  }
  if (resolvedIdentity !== undefined && resolvedStop === undefined && stopped) {
    errors.push(new Error('Braid stop result was unavailable; exact cloud cleanup was refused'))
  } else if (resolvedIdentity !== undefined && resolvedStop === undefined) {
    if (packed?.binary === undefined || config === undefined) {
      errors.push(new Error('Braid stop was unavailable; exact cloud cleanup was refused'))
    } else {
      const stoppedResult = await attemptCleanup(errors, 'Braid stop', () =>
        stop({
          binary: packed.binary,
          targetConfig: config,
          runId: resolvedIdentity.run.id,
          timeout: timeoutMs,
        }),
      )
      if (stoppedResult.ok) {
        resolvedStop = stoppedResult.value
        const verifiedStop = await attemptCleanup(errors, 'Braid stop identity', () =>
          assertStopResultMatchesIdentity(resolvedStop, resolvedIdentity),
        )
        didStop = verifiedStop.ok
      }
    }
  }

  let afterStop
  let cleanup
  if (resolvedIdentity !== undefined && didStop && processExited && processGroupExited) {
    if (client === undefined) {
      errors.push(
        new Error('Sandbox observation client was unavailable; exact deletion was refused'),
      )
    } else {
      let observeStopError
      let afterStopObserved
      try {
        afterStopObserved = await observe(
          client,
          resolvedIdentity.controlRef,
          resolvedIdentity.run.id,
          timeoutMs,
        )
      } catch (error) {
        observeStopError = error
      }
      if (observeStopError === undefined) {
        afterStop = afterStopObserved
        const deleted = await attemptCleanup(errors, 'exact Sandbox deletion', () =>
          cleanupSandbox(client, resolvedIdentity, timeoutMs),
        )
        if (deleted.ok) {
          cleanup = deleted.value
          try {
            assertInteractiveOwnedResourceCleanup(
              cleanup,
              resolvedIdentity.controlRef.environmentId,
            )
          } catch (error) {
            errors.push(error)
          }
        }
      } else {
        // Braid's interactive stop releases the retained environment once the
        // provider reported the exit (the proof observed that exact exit while
        // the session still existed). A sandbox already absent after such a stop
        // is confirmed cleanup when no owned interactive resource remains; only
        // an unresolvable sandbox with leftovers keeps the observation failure.
        const absent = await releasedByStopCleanup(
          client,
          resolvedIdentity.controlRef,
          resolvedIdentity.run.id,
          timeoutMs,
        )
        if (absent !== undefined) {
          afterStop = absent.afterStop
          cleanup = absent.cleanup
        } else {
          errors.push(cleanupFailure('stopped Sandbox observation', observeStopError))
          errors.push(
            new Error('stopped Sandbox was neither observable nor provably released by the stop'),
          )
        }
      }
    }
  } else if (resolvedIdentity !== undefined && didStop) {
    errors.push(new Error('PTY process group did not exit; exact cloud deletion was refused'))
  } else if (resolvedIdentity !== undefined) {
    errors.push(new Error('Braid stop was not proven'))
    cleanup = await deleteAfterUnprovenStop(errors, client, () =>
      cleanupSandbox(client, resolvedIdentity, timeoutMs),
    )
  }

  if (config !== undefined) {
    if (!processExited || !processGroupExited) {
      errors.push(
        new Error('Braid workspace cleanup was refused while the PTY process group remained'),
      )
    } else {
      const workspace = await attemptCleanup(errors, 'Braid workspace cleanup', () =>
        config.cleanup(),
      )
      if (
        workspace.ok &&
        (workspace.value?.credentialRemoved !== true ||
          workspace.value?.temporaryRootRemoved !== true)
      )
        errors.push(new Error('Braid workspace cleanup returned incomplete evidence'))
    }
  }
  if (packed !== undefined) {
    if (processExited && processGroupExited) {
      await attemptCleanup(errors, 'packed Braid cleanup', () => packed.cleanup())
    } else {
      errors.push(
        new Error('packed Braid cleanup was refused while the PTY process group remained alive'),
      )
    }
  }

  if (errors.length > 0) {
    const failure = new AggregateError(errors, 'Braid interactive proof cleanup incomplete')
    failure.code = 'BRAID_INTERACTIVE_CLEANUP_INCOMPLETE'
    throw failure
  }
  return {
    processExited,
    processGroupExited,
    processCleanup: runtime?.processCleanup,
    identity: resolvedIdentity,
    ...(providerMaterialization === undefined ? {} : { providerMaterialization }),
    stop: resolvedStop,
    afterStop,
    cleanup,
  }
}

async function stopThroughBraid(binary, config, runId, timeoutMs) {
  const initialized = await initializedSession(binary, config)
  let result
  try {
    const before = await rpcState(initialized.session)
    const beforeRun = runFromState(before.state, runId)
    if (RUN_STATUS_AFTER_STOP.has(beforeRun?.status)) {
      result = {
        operationId: undefined,
        acknowledgement: { outcome: 'already-applied' },
        run: beforeRun,
        controlRef: exactControlRef(beforeRun.controlRef, 'already-stopped Braid run'),
      }
    } else {
      assert.ok(
        isCancellableInteractiveRunStatus(beforeRun?.status) ||
          (beforeRun?.status === 'unknown' && beforeRun.controlRef != null),
        `Braid stop cannot target run status ${beforeRun?.status ?? 'missing'}`,
      )
      const operationId = interactiveStopOperationId()
      const acknowledgement = await rpcRequest(
        initialized.session,
        'cancel_run',
        { runId, reason: 'Braid packed-binary interactive live proof complete' },
        operationId,
      )
      assert.ok(
        acknowledgement.outcome === 'accepted' || acknowledgement.outcome === 'replayed',
        `Braid stop did not return an accepted or replayed outcome: ${JSON.stringify(acknowledgement)}`,
      )
      const terminal = await initialized.session.waitFor(
        'Braid interactive stop state',
        (candidate) => stoppedRunFromState(candidate, runId) !== undefined,
        timeoutMs,
      )
      const stoppedRun = stoppedRunFromState(terminal, runId)
      assert.ok(stoppedRun, 'Braid stop did not return the target run')
      assert.ok(RUN_STATUS_AFTER_STOP.has(stoppedRun.status))
      const controlRef = assertControlRefsEqual(
        beforeRun.controlRef,
        stoppedRun.controlRef,
        'Braid stop state control reference',
      )
      result = { operationId, acknowledgement, run: stoppedRun, controlRef }
    }
  } finally {
    const processCleanup = await closeBraidWithProof(
      initialized.session,
      'Braid interactive stop RPC process',
    )
    if (result !== undefined) result = { ...result, processCleanup }
  }
  return result
}

function proofMarkers() {
  const seed = (label) => `braid_interactive_${label}_${randomUUID().replaceAll('-', '')}`
  const proofId = `braid-live-interactive-${randomUUID().replaceAll('-', '')}`
  const [outputSeed, inputSeed, reconnectSeed] = ['output', 'input', 'reconnect'].map(seed)
  return {
    proofId,
    outputSeed,
    inputSeed,
    reconnectSeed,
    output: outputSeed.toUpperCase(),
    input: inputSeed.toUpperCase(),
    reconnect: reconnectSeed.toUpperCase(),
    inputPath: `.braid-live/${proofId}/native-input.txt`,
    reconnectPath: `.braid-live/${proofId}/native-reconnect.txt`,
  }
}

/** The local run and provider control reference stay the same across attach, reconnect and stop. */
function identityContinuityEvidence(initial, reconnected, final) {
  return {
    sameLocalRun: initial.run.id === reconnected.run.id && initial.run.id === final.run.id,
    sameProviderControlRef: CONTROL_REF_FIELDS.every(
      (field) =>
        initial.controlRef[field] === reconnected.controlRef[field] &&
        initial.controlRef[field] === final.controlRef[field],
    ),
    identityContinuity: {
      initialLocalRunId: initial.run.id,
      reconnectedLocalRunId: reconnected.run.id,
      finalLocalRunId: final.run.id,
      initialControlRef: initial.controlRef,
      reconnectedControlRef: reconnected.controlRef,
      finalControlRef: final.controlRef,
    },
  }
}

async function runProof({
  repository: targetRepository = repository,
  environment = process.env,
  proofWindow,
  proofScope = 'native-08',
  runner = 'pi',
  profile,
  providerOptions = {},
  castPath,
  steer = false, // attached steering is exercised explicitly by LIVE-08 --steer
  requireZeroActiveResourceDelta = true, // false on a shared key: the exact census is the proof
} = {}) {
  const timeoutMs = positiveEnvironment(
    environment,
    'BRAID_TANGLE_SANDBOX_INTERACTIVE_TIMEOUT_MS',
    DEFAULT_TIMEOUT_MS,
  )
  const exitTimeoutMs = Math.min(DEFAULT_PROCESS_EXIT_TIMEOUT_MS, timeoutMs)
  const idleTtlSeconds = positiveEnvironment(
    environment,
    'BRAID_TANGLE_SANDBOX_INTERACTIVE_IDLE_TTL_SECONDS',
    DEFAULT_IDLE_TTL_SECONDS,
  )
  const values = { ...sandboxConfiguration(environment), runner }
  if (!values.credentialValue) {
    throw protectedUnavailable(
      'SANDBOX_OBSERVATION_CREDENTIAL_REQUIRED',
      'The packed interactive proof needs a raw Sandbox credential to observe and clean its exact Braid resource',
    )
  }

  let packed
  let config
  let runtime
  let recordPath
  let identity
  let materialization
  // The last identity the flow verified; the failure-state capture can time out while Braid is wedged.
  let verifiedIdentity
  // Braid's stop result; a later proof step can fail before proofData records it.
  let stopResult
  let client
  let proofData
  let proofError
  let runObserved = false
  let stopped = false
  const proofStartedAt = performance.now()
  const usageRecords = []
  const identityRecords = []
  let metrics
  try {
    packed = await installPackedBraid(targetRepository, {
      tarballPath: environment.BRAID_RELEASE_TARBALL,
    })
    if (
      typeof environment.BRAID_LIVE_TARBALL_SHA256 === 'string' &&
      packed.tarballSha256 !== environment.BRAID_LIVE_TARBALL_SHA256
    )
      throw new Error('LIVE-08 installed another tarball than the release candidate')
    config = await prepareReleaseSandboxWorkspace({
      repository: targetRepository,
      environment: withoutEnvironment(
        configurationEnvironment(environment),
        SECRET_ENVIRONMENT_NAMES,
      ),
      kind: values.kind,
      endpoint: values.endpoint,
      model: profile?.model?.default ?? values.model,
      runner: values.runner,
      modelProvider: profile?.model?.provider ?? values.modelProvider,
      ...(profile === undefined ? {} : { profile }),
      workspaceRequest: workspaceRequestFor(environment),
      providerOptions: {
        lifecycle: 'retained',
        idleTtlSeconds,
        ...providerOptions,
      },
      credentialRef: values.credentialRef,
      credentialValue: values.credentialValue,
    })
    client = observeOwnedSandbox(
      new Sandbox({ baseUrl: values.endpoint, apiKey: values.credentialValue }),
    )
    const observeBefore = async () => {
      usageRecords.push(await usage(client, 'before'))
      identityRecords.push(await accountIdentity(client, 'before'))
      if (proofWindow !== undefined) {
        assert.equal(
          usageRecords[0]?.value?.activeSandboxes,
          0,
          'Protected native before-census must be zero',
        )
        assert.ok(
          identityRecords[0]?.value && !identityRecords[0]?.error,
          'Protected native account identity was unavailable',
        )
      }
    }
    if (proofWindow === undefined) await observeBefore()
    else {
      await proofWindow.before(proofScope, observeBefore)
      await proofWindow.reserve(proofScope, 1)
    }
    recordPath = join(config.root, 'interactive-state.json')
    runtime = createPty(packed.binary, config, recordPath, exitTimeoutMs, values.runner)
    await runtime.waitForComposer(timeoutMs)

    const markers = proofMarkers()

    const [interactiveCommand, inputCommand, detach, , attach, reconnectCommand] =
      interactiveProofCommandSequence(markers).map((command) => harnessCommand(command, runner))
    const promptCount = occurrences(runtime.output, markers.output)
    const interactiveBeforeScreen = runtime.screen
    const interactiveActionRevision = runtime.terminalOutputRevision
    proofWindow?.assertAdmission()
    await runtime.submit(interactiveCommand)
    await waitForNativeAnswer(runtime, markers.output, promptCount, timeoutMs)
    await runtime.waitForReady(timeoutMs, interactiveActionRevision, interactiveBeforeScreen)
    const { frame: initialFrame, identity: initialIdentity } =
      await waitForInteractiveIdentityFrame({
        captureFrame: () => captureStateFrame(runtime, recordPath, timeoutMs),
        timeoutMs,
      })
    runObserved = stateDiagnostic(initialFrame).length > 0
    verifiedIdentity = initialIdentity
    proofWindow?.admitted(
      proofScope,
      initialIdentity.run.id,
      initialIdentity.controlRef.environmentId,
    )
    const initialAttach = await observeSandbox(
      client,
      initialIdentity.controlRef,
      initialIdentity.run.id,
      timeoutMs,
      true,
      { cols: 120, rows: 36 },
    )
    const inputBeforeScreen = runtime.screen
    const inputActionRevision = runtime.terminalOutputRevision
    await runtime.submit(inputCommand)
    const inputEvidence = await waitForProviderReadback(
      client,
      initialIdentity.controlRef,
      initialIdentity.run.id,
      markers.inputPath,
      `${markers.input}\n`,
      timeoutMs,
      enterAgainOnce(runtime, 'interactive input'),
    )
    await runtime.waitForReady(timeoutMs, inputActionRevision, inputBeforeScreen)

    runtime.write(detach)
    await proveTuiReturned(runtime, timeoutMs, 'native interactive detach')
    const attachOutputRevision = runtime.terminalOutputRevision
    const attachBeforeScreen = runtime.screen
    await submitBraidCommand(runtime, attach, timeoutMs)
    await runtime.waitForReady(timeoutMs, attachOutputRevision, attachBeforeScreen)
    const steerAttached = steer && (await steerTwiceThroughBraid(packed, config, initialIdentity))
    const resizeOutputRevision = runtime.terminalOutputRevision
    runtime.resize(100, 30)
    await runtime.waitForTerminalQuiescence(timeoutMs, resizeOutputRevision)
    const resized = await observeSandbox(
      client,
      initialIdentity.controlRef,
      initialIdentity.run.id,
      timeoutMs,
      true,
      { cols: 100, rows: 30 },
    )
    const reconnectedFrame = await captureStateFrame(runtime, recordPath, timeoutMs)
    const reconnectedIdentity = recoverInteractiveIdentity(reconnectedFrame)
    assert.ok(reconnectedIdentity, 'reconnected frame did not contain one exact Braid run identity')
    assert.equal(
      reconnectedIdentity.run.id,
      initialIdentity.run.id,
      'native reconnect changed the local run identity',
    )
    assertControlRefsEqual(
      initialIdentity.controlRef,
      reconnectedIdentity.controlRef,
      'native reconnect provider control reference',
    )
    verifiedIdentity = reconnectedIdentity
    const reconnectBeforeScreen = runtime.screen
    const reconnectActionRevision = runtime.terminalOutputRevision
    await runtime.submit(reconnectCommand)
    const reconnectEvidence = await waitForProviderReadback(
      client,
      initialIdentity.controlRef,
      initialIdentity.run.id,
      markers.reconnectPath,
      `${markers.reconnect}\n`,
      timeoutMs,
      enterAgainOnce(runtime, 'interactive reconnect input'),
    )
    await runtime.waitForReady(timeoutMs, reconnectActionRevision, reconnectBeforeScreen)
    runtime.write(detach)
    await proveTuiReturned(runtime, timeoutMs, 'native interactive reconnect detach')
    const exit = await runtime.close()
    assert.equal(exit.exitCode, 0, 'packed Braid TUI exited with a non-zero status')

    const record = JSON.parse(await readFile(recordPath, 'utf8'))
    identity = assertInteractiveRecord(record, environment)
    assert.equal(
      identity.run.id,
      initialIdentity.run.id,
      'final TUI state changed the local run identity',
    )
    assertControlRefsEqual(
      initialIdentity.controlRef,
      identity.controlRef,
      'final TUI state provider control reference',
    )
    const steerDetached = steer && (await steerTwiceThroughBraid(packed, config, identity))
    const steerJournal = await steerTurnsFromJournal(
      config,
      interactiveAdmissionIdentity(record, identity.run).admission.ref.run.sessionId,
      [steerAttached, steerDetached],
    )
    const beforeStopObservation = await observeSandbox(
      client,
      identity.controlRef,
      identity.run.id,
      timeoutMs,
      true,
      { cols: 100, rows: 30 },
    )
    const { stop, providerExecution } = await interactiveStopProviderEvidence({
      box: beforeStopObservation.box,
      controlRef: identity.controlRef,
      sessionRef: interactiveAdmissionIdentity(record, identity.run).admission.ref,
      dispatchStop: async () => {
        const stopResultInner = await stopThroughBraid(
          packed.binary,
          config,
          identity.run.id,
          timeoutMs,
        )
        stopped = true
        stopResult = stopResultInner
        return stopResultInner
      },
      timeoutMs,
    })
    const beforeStop = { ...beforeStopObservation }
    delete beforeStop.box
    proofData = {
      markers,
      initialAttach,
      resized,
      beforeStop,
      stop,
      recordState: record.state,
      inputEvidence,
      reconnectEvidence,
      steer: steer && { attached: steerAttached, detached: steerDetached, journal: steerJournal },
      providerExecution,
      ...identityContinuityEvidence(initialIdentity, reconnectedIdentity, identity),
    }
  } catch (error) {
    const failures = [error]
    if (runtime !== undefined && !runtime.exited && recordPath !== undefined) {
      try {
        const failureFrame = await captureStateFrame(runtime, recordPath, exitTimeoutMs)
        materialization = interactiveMaterializationEvidence(failureFrame)
        runObserved ||= materialization?.runId !== undefined
        identity ??= recoverInteractiveIdentity(failureFrame)
        failures.push(
          new Error(`failure Braid state: ${JSON.stringify(stateDiagnostic(failureFrame))}`),
        )
      } catch (captureError) {
        failures.push(
          new Error(`failure-state identity capture failed: ${safeMessage(captureError)}`, {
            cause: captureError,
          }),
        )
      }
    }
    identity ??= verifiedIdentity
    failures.push(new Error(`last Braid terminal screen: ${terminalDiagnostic(runtime)}`))
    proofError = new AggregateError(failures, 'Braid native interactive flow failed')
  }
  if (castPath !== undefined && runtime !== undefined)
    proofError = await writeRecording(runtime, castPath, values.credentialValue, proofError)

  let cleanup
  let cleanupError
  try {
    cleanup = await finalizeInteractiveProof({
      packed,
      config,
      runtime,
      recordPath,
      identity,
      materialization,
      client,
      timeoutMs,
      exitTimeoutMs,
      executionStarted: runObserved,
      stopped,
      stopResult: proofData?.stop ?? stopResult,
    })
  } catch (error) {
    cleanupError = error
  }

  if (proofWindow !== undefined) {
    if (cleanup?.cleanup?.confirmed && cleanup?.identity?.controlRef?.environmentId) {
      const exact = cleanup.identity
      proofWindow.admitted(proofScope, exact.run.id, exact.controlRef.environmentId)
      proofWindow.deleted(proofScope, exact.controlRef.environmentId)
    }
    proofWindow.cleaned(
      proofScope,
      proofError === undefined &&
        cleanupError === undefined &&
        cleanup?.cleanup?.confirmed === true,
    )
  }
  if (client !== undefined) {
    const observeAfter = async () => {
      usageRecords.push(
        await settledUsage(
          client,
          'after',
          usageRecords.find((entry) => entry.phase === 'before')?.value,
        ),
      )
      identityRecords.push(await accountIdentity(client, 'after'))
    }
    if (proofWindow === undefined) await observeAfter()
    else await proofWindow.after(proofScope, observeAfter)
  }
  if (proofError === undefined && cleanupError === undefined) {
    try {
      const beforeUsage = usageRecords.find((entry) => entry.phase === 'before')
      const afterUsage = usageRecords.find((entry) => entry.phase === 'after')
      const usageDelta = resourceDelta(afterUsage?.value, beforeUsage?.value)
      const usageObservationComplete =
        beforeUsage?.error === undefined &&
        beforeUsage?.value !== undefined &&
        beforeUsage?.value !== null &&
        afterUsage?.error === undefined &&
        afterUsage?.value !== undefined &&
        afterUsage?.value !== null &&
        usageDelta.activeSandboxes !== null
      assert.equal(usageObservationComplete, true, 'interactive usage telemetry was unavailable')
      if (requireZeroActiveResourceDelta) {
        assert.equal(usageDelta.activeSandboxes, 0, 'interactive cleanup changed active usage')
      }
      const accountIdentityConsistency = assertStableAccountIdentity(identityRecords)
      const telemetry = telemetryDisclosure(
        proofData.stop.run,
        proofData.recordState,
        proofData.beforeStop,
        { identityDigest: accountIdentityConsistency.identityDigest },
      )
      const spend = singleRunSpendDisclosure(proofData.stop.run)
      const timing = {
        status: 'observed',
        milliseconds: performance.now() - proofStartedAt,
      }
      assertInteractiveTelemetry(telemetry, spend, timing, environment, proofData.providerExecution)
      metrics = {
        usage: usageRecords.map((entry) => ({
          phase: entry.phase,
          status:
            entry.error !== undefined
              ? 'unavailable'
              : entry.value === undefined
                ? 'missing'
                : entry.value === null
                  ? 'unavailable'
                  : 'observed',
          ...(entry.value === undefined ? {} : { value: entry.value }),
          ...(entry.error ? { error: entry.error } : {}),
        })),
        accountIdentities: identityRecords.map((entry) => ({
          phase: entry.phase,
          status: entry.error ? 'unavailable' : entry.value === undefined ? 'missing' : 'observed',
          ...(entry.value === undefined
            ? {}
            : { value: publicAccountIdentityEvidence(entry.value) }),
          ...(entry.error ? { error: entry.error } : {}),
        })),
        accountIdentityConsistency,
        usageDelta,
        telemetry,
        spend,
        timing,
      }
    } catch (error) {
      proofError = new AggregateError([error], 'Braid interactive telemetry proof failed')
    }
  }

  if (proofError !== undefined && cleanup?.providerMaterialization !== undefined) {
    const prior = proofError instanceof AggregateError ? [...proofError.errors] : [proofError]
    const materialization = cleanup.providerMaterialization
    const phase = materialization.phase ?? 'no-retained-phase'
    const cleanupMessage =
      materialization.matchedCount === 0
        ? `Sandbox interactive resource absence confirmed before ${phase} for ${materialization.runId}`
        : `Sandbox interactive resource cleanup confirmed after ${phase} for ${materialization.runId}; removed ${materialization.matchedCount}`
    proofError = new AggregateError([...prior, new Error(cleanupMessage)], proofError.message)
  }

  if (proofError !== undefined && cleanupError !== undefined)
    throw new AggregateError(
      [proofError, cleanupError],
      'Braid interactive proof failed and cleanup was incomplete',
    )
  if (cleanupError !== undefined) throw cleanupError
  if (proofError !== undefined) throw proofError
  assert.ok(proofData && cleanup, 'interactive proof completed without proof and cleanup evidence')

  return {
    status: 'passed',
    proof: 'braid-packed-binary-native-interactive',
    checks: {
      packedBinary: true,
      interactiveCommand: true,
      input: proofData.inputEvidence?.matched === true,
      detach: true,
      reconnect: true,
      providerBoundInput: proofData.inputEvidence?.matched === true,
      providerBoundReconnect: proofData.reconnectEvidence?.matched === true,
      ...(proofData.steer && { steerOncePerOperation: proofData.steer.journal.once }),
      singleProviderExecution: proofData.providerExecution?.matched === true,
      terminalResize:
        proofData.resized.geometry?.cols === 100 && proofData.resized.geometry?.rows === 30,
      sameLocalRun: proofData.sameLocalRun === true,
      sameProviderControlRef: proofData.sameProviderControlRef === true,
      sandboxObservedBeforeStop: proofData.beforeStop.terminal?.isRunning === true,
      stopThroughBraid: RUN_STATUS_AFTER_STOP.has(proofData.stop.run.status),
      sandboxObservedStopped: cleanup.afterStop?.stopped === true,
      exactSandboxCleanup: cleanup.cleanup?.confirmed === true,
      exactOwnedResourceSetCleanup:
        cleanup.cleanup?.confirmed === true && cleanup.cleanup?.matchedCount === 1,
      accountIdentityStable: metrics.accountIdentityConsistency?.stable === true,
      activeResourceDelta: metrics.usageDelta?.activeSandboxes === 0,
      telemetryComplete: metrics.telemetry?.completeDisclosure === true,
      spendDisclosed: metrics.spend?.rows?.length === 1,
      latencyObserved: metrics.timing?.status === 'observed',
      processExitedBeforeWorkspaceCleanup: cleanup.processExited === true,
      processGroupExitedBeforeWorkspaceCleanup: cleanup.processGroupExited === true,
    },
    binary: { tarballSha256: packed.tarballSha256 },
    configuration: configEvidence(config),
    run: {
      localRunId: proofData.stop.run.id,
      controlRef: identity.controlRef,
      ...identity.journal,
      stoppedStatus: proofData.stop.run.status,
    },
    sandbox: {
      initialAttach: proofData.initialAttach,
      resized: proofData.resized,
      beforeStop: proofData.beforeStop.resource,
      afterStop: cleanup.afterStop.resource,
      cleanup: cleanup.cleanup,
    },
    identityContinuity: proofData.identityContinuity,
    steer: proofData.steer,
    processCleanup: cleanup.processCleanup,
    providerEvidence: {
      input: proofData.inputEvidence,
      reconnect: proofData.reconnectEvidence,
    },
    providerExecution: proofData.providerExecution,
    usage: metrics.usage,
    accountIdentities: metrics.accountIdentities,
    accountIdentityConsistency: metrics.accountIdentityConsistency,
    usageDelta: metrics.usageDelta,
    telemetry: metrics.telemetry,
    spend: metrics.spend,
    timing: metrics.timing,
    markers: { ...proofData.markers, workspaceTrustAnswered: runtime.workspaceTrustAnswered },
  }
}

export async function runInteractiveProof({
  repository: targetRepository = repository,
  environment = process.env,
  invocationId = proofInvocation('live-tangle'),
  proofWindow,
} = {}) {
  const startedAt = new Date().toISOString()
  let nativeTerminal
  let cloudInteraction
  if (proofWindow === undefined) {
    nativeTerminal = await runProof({ repository: targetRepository, environment })
    cloudInteraction = await runCloudInteractionProof({
      repository: targetRepository,
      environment,
      values: sandboxConfiguration(environment),
    })
  } else {
    const settle = async (scope, operation) => {
      try {
        return await operation()
      } catch (error) {
        proofWindow.cleaned(scope, false)
        throw error
      }
    }
    const results = await Promise.allSettled([
      settle('native-08', () =>
        runProof({ repository: targetRepository, environment, proofWindow }),
      ),
      settle('cloud-08', () =>
        runCloudInteractionProof({
          repository: targetRepository,
          environment,
          values: sandboxConfiguration(environment),
          proofWindow,
          proofScope: 'cloud-08',
          admissionAfter: 'native-08',
        }),
      ),
    ])
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason)
    if (errors.length > 0) throw new AggregateError(errors, 'Interactive epoch proofs failed')
    nativeTerminal = results[0].value
    cloudInteraction = results[1].value
  }
  assert.equal(
    nativeTerminal.binary.tarballSha256,
    cloudInteraction.binary.tarballSha256,
    'LIVE-08 subproofs installed different Braid tarballs',
  )
  const evidence = proofReceipt({
    invocationId,
    operation: PROOF_OPERATIONS.tangleSandboxInteractive,
    startedAt,
    completedAt: new Date().toISOString(),
    config: nativeTerminal.configuration,
    runIds: [nativeTerminal.run.localRunId, cloudInteraction.runId],
    environmentId: nativeTerminal.run.controlRef.environmentId,
    facts: {
      environmentId: nativeTerminal.run.controlRef.environmentId,
      localRunId: nativeTerminal.run.localRunId,
      stoppedStatus: nativeTerminal.run.stoppedStatus,
      cloudControl: nativeTerminal.run.controlRef,
      exactResource: nativeTerminal.checks.exactSandboxCleanup,
      processExitedBeforeWorkspaceCleanup:
        nativeTerminal.checks.processExitedBeforeWorkspaceCleanup,
      terminalResize: nativeTerminal.checks.terminalResize,
      processGroupExitedBeforeWorkspaceCleanup:
        nativeTerminal.checks.processGroupExitedBeforeWorkspaceCleanup,
      providerInput: nativeTerminal.checks.providerBoundInput,
      providerReconnect: nativeTerminal.checks.providerBoundReconnect,
      singleProviderExecution: nativeTerminal.checks.singleProviderExecution,
      exactOwnedResourceSetCleanup: nativeTerminal.checks.exactOwnedResourceSetCleanup,
      accountIdentityStable: nativeTerminal.checks.accountIdentityStable,
      activeResourceDelta: nativeTerminal.usageDelta.activeSandboxes,
      telemetryComplete: nativeTerminal.checks.telemetryComplete,
      spendDisclosed: nativeTerminal.checks.spendDisclosed,
      latencyObserved: nativeTerminal.checks.latencyObserved,
      cloudInteractionRunId: cloudInteraction.runId,
      cloudInteractionEnvironmentId: cloudInteraction.controlRef.environmentId,
      cloudInteractionId: cloudInteraction.interaction.interactionId,
      cloudInteractionResponseOperationId: cloudInteraction.response.operationId,
      cloudInteractionCompleted: cloudInteraction.interaction.terminalStatus === 'completed',
      cloudInteractionCleanup: cloudInteraction.cleanup.confirmed === true,
    },
    checks: INTERACTIVE_PROOF_CHECKS,
    observations: { nativeTerminal, cloudInteraction },
    environment,
  })
  return {
    status: 'passed',
    measurement: scalarMeasurement('LIVE-08'),
    evidence,
  }
}

/** The runners one invocation proves: `--runner pi,codex`, else the profile harness, else Pi. */
export function proofRunners(value, profile) {
  const runners = (value ?? profile?.harness ?? 'pi')
    .split(',')
    .map((runner) => runner.trim())
    .filter((runner) => runner.length > 0)
  assert.ok(runners.length > 0, 'LIVE-08 --runner names no runner')
  assert.equal(new Set(runners).size, runners.length, 'LIVE-08 --runner repeats a runner')
  if (profile !== undefined)
    assert.deepEqual(runners, [profile.harness], 'LIVE-08 --profile harness must match --runner')
  return runners
}

/** One runner's file beside the named one when several runners share an invocation. */
export function runnerPath(path, runner, runnerCount) {
  if (path === undefined || runnerCount === 1) return path
  const dot = path.lastIndexOf('.')
  return dot > path.lastIndexOf('/')
    ? `${path.slice(0, dot)}-${runner}${path.slice(dot)}`
    : `${path}-${runner}`
}

function failureResult(error, environment) {
  const status = error?.unavailable === true ? 'unavailable' : 'failed'
  const messages = interactiveFailureMessages(error, environment)
  return { status, error: messages[0], causes: messages.slice(1) }
}

export async function main(argv = process.argv, environment = process.env) {
  const outputPath = argument('output', argv)
  // --profile is an AgentProfile file; --provider-options is a tangle-sandbox connection's
  // providerOptions, such as the retained recipe in docs/05-profiles-and-connections.md.
  const jsonFile = async (name) =>
    argument(name, argv) && JSON.parse(await readFile(argument(name, argv), 'utf8'))
  let runners
  const results = {}
  try {
    if (outputPath) await rm(outputPath, { force: true })
    const profile = (await jsonFile('profile')) || undefined
    runners = proofRunners(argument('runner', argv), profile)
    const providerOptions = (await jsonFile('provider-options')) || undefined
    // Runners run one after another: each proof owns one retained Sandbox and its cleanup.
    for (const runner of runners) {
      try {
        results[runner] = await runProof({
          environment,
          runner,
          profile,
          requireZeroActiveResourceDelta: false,
          providerOptions,
          castPath: runnerPath(argument('cast', argv), runner, runners.length),
          steer: argv.includes('--steer'),
        })
      } catch (error) {
        if (runners.length === 1) throw error
        results[runner] = failureResult(error, environment)
      }
    }
  } catch (error) {
    const failure = failureResult(error, environment)
    process.stderr.write(`${safeJson(failure, environment)}\n`)
    return failure.status === 'unavailable' ? EXIT_CODES.unavailable : EXIT_CODES.failed
  }
  const statuses = runners.map((runner) => results[runner].status)
  const result =
    runners.length === 1
      ? results[runners[0]]
      : {
          status: statuses.every((status) => status === 'passed') ? 'passed' : 'failed',
          proof: 'braid-packed-binary-native-interactive-runners',
          runners: results,
        }
  if (outputPath) await writeFile(outputPath, `${safeJson(result, environment)}\n`)
  process.stdout.write(`${safeJson(result, environment)}\n`)
  if (result.status === 'passed') return EXIT_CODES.passed
  return statuses.every((status) => status === 'unavailable')
    ? EXIT_CODES.unavailable
    : EXIT_CODES.failed
}

if (process.argv[1] === scriptPath) process.exitCode = await main()
