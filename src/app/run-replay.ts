import { setTimeout as sleep } from 'node:timers/promises'
import { canonicalDigest } from '../domain/canonical.js'
import type { BraidEvent } from '../domain/events.js'
import { UNKNOWN_TURN_USAGE } from '../domain/run-usage.js'
import type { BraidRun, BraidState } from '../domain/state.js'
import {
  isNativeContinuationRefusal,
  type ProviderRunSnapshot,
  type RetainedExecutionRecoveryContext,
  RunStartRefusedError,
} from '../ports/execution.js'
import type { ReconcileInput, ReconnectInput, ReplayPort } from './application-ports.js'
import { AppError } from './errors.js'
import {
  safeSnapshotDetail,
  safeSnapshotText,
  safeSnapshotUsage,
  snapshotFailure,
} from './provider-snapshot.js'
import { isProviderNotReady, isProviderUnreachable, runtimeFailure } from './provider-values.js'
import { commitWhile, whileRunStatus } from './run-guarded-commit.js'
import { stopHungRun } from './run-hung-stop.js'
import { retainedExecutionRecoveryContext } from './run-recovery-context.js'
import { finishRefusedContinuation, isLastOnBranch } from './run-refused-continuation.js'
import {
  awaitsDispatch,
  dispatchLimitMs,
  endsProviderRun,
  hungLimitMs,
  IdleArm,
  type PumpOutcome,
  pumpWithIdleBound,
  resultIdleMs,
  STALLED,
  silenceLimitFor,
  silentRunnerReason,
  stallDetail,
  statusTimeoutMs,
  streamIdleMs,
  withinDeadline,
} from './run-stall.js'
import { coalesceReadyEvents } from './run-stream-coalescing.js'

interface RecoveryReconnectInput extends ReconnectInput {
  readonly priorFailureDetail?: string
  /** The live stream went silent: say so, and ask the provider before replaying. */
  readonly stallDetail?: string
  /** When the provider last showed the run alive, on the `performance.now()` clock. */
  readonly silentSince?: number
}

interface RecoveryReconcileInput extends ReconcileInput {
  readonly priorFailureDetail?: string
}

export async function reconnectRun(
  context: ReplayPort,
  input: RecoveryReconnectInput,
): Promise<BraidState> {
  const run = context.findRun(input.runId)
  if (context.isTerminal(run.status) && run.status !== 'unknown') {
    return structuredClone(context.currentState())
  }
  if (
    !run.capabilities.streaming.replay ||
    !run.capabilities.events.cursor ||
    !context.execution.reconnect
  )
    throw new AppError(
      'CAPABILITY_UNAVAILABLE',
      'The selected execution path does not report replay with a stable cursor',
    )
  if (run.status !== 'reconnecting') {
    await context.commitAndWait({
      kind: 'run.reconnecting',
      runId: run.id,
      ...(run.lastCursor === undefined ? {} : { after: run.lastCursor }),
      ...(input.stallDetail === undefined ? {} : { detail: input.stallDetail }),
    })
  }
  let attachedNotified = false
  const reachability = new ProviderReachability(dispatchLimitMs(context.execution))
  const attached = () => {
    if (attachedNotified) return
    attachedNotified = true
    input.onAttached?.()
  }
  if (context.findRun(run.id).interactions.some((interaction) => interaction.status === 'pending'))
    attached()
  // A follow that still runs shares its signal, so one stop ends both. A signal that already
  // fired belongs to a follow that ended, as when its user detached: this one starts its own.
  const earlier = context.ledger.getAbort(run.id)
  const abort = earlier === undefined || earlier.signal.aborted ? new AbortController() : earlier
  context.ledger.setAbort(run.id, abort)
  context.ledger.clearDetached(run.id)
  // What the run says after Braid asked its provider to stop it and got no confirmation.
  let unconfirmedStop: string | undefined
  const reconcile = () => {
    const priorFailureDetail = unconfirmedStop ?? input.priorFailureDetail
    return reconcileRun(context, {
      runId: run.id,
      operationId: input.operationId,
      ...(priorFailureDetail === undefined ? {} : { priorFailureDetail }),
    })
  }
  try {
    // Each pass replays from the committed cursor. A pass that goes silent asks the provider
    // again, so a quiet long tool call keeps replaying while a lost provider ends as unknown.
    // Every step is bounded (stream idle, then status reads for at most one more idle bound), so
    // a reconnect re-attaches or settles within 2 x streamIdleMs + statusTimeoutMs of the replay
    // starting. A provider that ended the run is replayed under the result bound instead, since
    // its exact result follows the last event.
    // A provider that refuses the connection is asked again within ProviderReachability's window:
    // a Bridge restart keeps the run, and the next pass replays it from the committed cursor.
    // A provider that keeps answering "live" while sending nothing keeps the run open for as long
    // as it says so: its runner's process lives, and a second session beside it would lose the
    // first one's memory. Once the silence limit has passed since its last event, the run says so,
    // for the messages that wait behind it. A run inside a tool call it started waits the longer
    // tool limit, since a build or a test suite sends nothing until it ends. A run that waits on a
    // person's answer is silent by design, so that wait never counts.
    // A silence past the hung limit with a message waiting ends the run, once its provider
    // confirms the stop (stopHungRun). A stop asked for and not confirmed is settled here before
    // each replay, also when the provider has ended the run, so a late word still counts as it.
    let probeFirst = input.stallDetail !== undefined
    let terminalProbes = 0
    let providerEnded = false
    let liveStatus: string | undefined
    const patience = new StatusPatience(streamIdleMs(context.execution))
    const silence = new ProviderSilence(input.silentSince)
    const stopped = () => abort.signal.aborted || context.ledger.isDetached(run.id)
    for (;;) {
      // A cancel that came in while Braid waited to send the message again decides: the message
      // is not sent, and the run ends as that cancel is answered.
      const waiting = context.findRun(run.id)
      if (
        awaitsDispatch(waiting) &&
        (waiting.status === 'unknown' || context.ledger.isExplicitlyCancelled(run.id))
      ) {
        await context.ledger.controlForRun(run.id, 'cancel')?.completion.catch(() => undefined)
        break
      }
      if (probeFirst) {
        const verdict = await probeProvider(context, run.id, abort.signal)
        // Right after a refused connection, `unknown` or no answer is the same restart or load seen
        // through the status read, so it is asked again too; otherwise the answer stands.
        const retry =
          verdict.kind === 'unreachable' ||
          ((verdict.kind === 'unknown' || verdict.kind === 'unanswered') && reachability.active)
        if (retry && !stopped() && (await reachability.wait(abort.signal, verdict.cause))) continue
        if (verdict.kind === 'unanswered' && !stopped() && patience.again()) continue
        if (verdict.kind !== 'live' && verdict.kind !== 'terminal') {
          await commitUnknownIfLive(
            context,
            run.id,
            `${unconfirmedStop ?? 'provider stream lost'}; ${verdict.detail}`,
          )
          break
        }
        patience.reset()
        attached()
        providerEnded = verdict.kind === 'terminal'
        if (verdict.kind === 'live') liveStatus = verdict.status
        if (verdict.kind === 'terminal') {
          // A terminal provider whose replay also stalls yields its result from the status read.
          terminalProbes += 1
          if (terminalProbes > 1) {
            await reconcile()
            break
          }
        }
      }
      if (!stopped()) {
        const tool = runningTool(context, run.id)
        const limitMs = silenceLimitFor(context.execution, tool)
        if (providerEnded || liveStatus === 'waiting' || awaitsPerson(context, run.id))
          silence.reset()
        else if (silence.due(limitMs) && unconfirmedStop === undefined)
          await reportSilence(context, run.id, silentRunnerReason(limitMs, liveStatus, tool))
        const hung = tool === undefined && silence.lasted(hungLimitMs(context.execution))
        const stop = await stopHungRun(context, run.id, hung)
        if (stop === 'stopped') break
        if (stop !== undefined && stop.unconfirmed !== unconfirmedStop) {
          unconfirmedStop = stop.unconfirmed
          await reportSilence(context, run.id, unconfirmedStop)
        }
      }
      let outcome: PumpOutcome
      try {
        // Only a newly committed event resets the window; a live status read alone does not.
        outcome = await replayFromCursor(context, run.id, abort, providerEnded, () => {
          reachability.reset()
          silence.reset()
          unconfirmedStop = undefined
          attached()
        })
      } catch (error) {
        if (!mayAnswerSoon(error) || stopped() || !(await reachability.wait(abort.signal, error)))
          throw error
        probeFirst = true
        continue
      }
      if (outcome === 'stalled') {
        if (stopped()) break
        // A run that resumed and then went silent again is reconnecting until the next event.
        const resumed = context.findRun(run.id)
        if (resumed.status === 'running' || resumed.status === 'waiting')
          await context.commitAndWait({
            kind: 'run.reconnecting',
            runId: run.id,
            ...(resumed.lastCursor === undefined ? {} : { after: resumed.lastCursor }),
            detail: stallDetail(context.execution),
          })
        probeFirst = true
        continue
      }
      if (outcome === 'ended' && !context.isTerminal(context.findRun(run.id).status))
        await reconcile()
      break
    }
  } catch (error) {
    const current = context.findRun(run.id)
    if (isNativeContinuationRefusal(error) && !context.isTerminal(current.status)) {
      // The message recovery asked for again was refused; asking once more repeats the answer.
      await finishRefusedContinuation(context, run.id, error)
    } else if (error instanceof RunStartRefusedError && !context.isTerminal(current.status)) {
      const failure = runtimeFailure(error, 'RUNTIME_EXECUTION_ERROR')
      await context.commitAndWait({
        kind: 'run.finished',
        runId: run.id,
        status: 'failed',
        finalText: '',
        usage: UNKNOWN_TURN_USAGE,
        error: failure.code,
        ...(failure.cause === undefined ? {} : { reason: failure.cause }),
      })
    } else if (!context.isTerminal(current.status))
      await context.commitAndWait({
        kind: 'run.unknown',
        runId: run.id,
        detail: recoveryFailureDetail(
          unconfirmedStop ?? input.priorFailureDetail,
          runtimeFailure(error, 'RUNTIME_RECONCILIATION_ERROR').text,
        ),
      })
  }
  return structuredClone(context.currentState())
}

/** Say what failed first and why recovery failed too, so a lost run is never a bare code. */
function recoveryFailureDetail(prior: string | undefined, recovery: string): string {
  if (prior === undefined) return `provider recovery failed: ${recovery}`
  return prior.endsWith(`: ${recovery}`)
    ? `${prior}; recovery failed the same way`
    : `${prior}; recovery failed: ${recovery}`
}

function withPriorFailure(prior: string | undefined, detail: string): string {
  return prior === undefined ? detail : `${prior}; ${detail}`
}

async function replayFromCursor(
  context: ReplayPort,
  runId: string,
  abort: AbortController,
  providerEnded: boolean,
  attached: () => void,
): Promise<PumpOutcome> {
  // The cursor is read at each pass: events committed by an earlier, stalled pass count.
  const run = context.findRun(runId)
  const reconnect = context.execution.reconnect?.bind(context.execution)
  if (reconnect === undefined) return 'ended'
  let sawTerminal = false
  const idle = new IdleArm()
  if (providerEnded) idle.settle(resultIdleMs(context.execution))
  else if (!awaitsDispatch(run)) idle.arm()
  // A replay re-sends the backlog of a long reasoning stream at once. Merged and read with a
  // turn of the event loop between groups, as the live stream is, it cannot hold requests,
  // output drains and timers behind its commits.
  const replay = reconnect({
    runId: run.id,
    ...(run.lastCursor === undefined ? {} : { after: run.lastCursor }),
    afterSequence: run.lastProviderSequence,
    ...(run.providerSessionId === undefined ? {} : { providerSessionId: run.providerSessionId }),
    ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
    ...recoveryContext(context, run),
    onRetainedAdmission: async (admission) => {
      const committed = context.commitAndWait({
        kind: 'run.retained.admitted',
        runId: run.id,
        admission,
      })
      if (committed !== undefined) await committed
      if (!awaitsDispatch(context.findRun(runId))) idle.arm()
    },
    dispatchLimitMs: dispatchLimitMs(context.execution),
    signal: abort.signal,
  })
  const outcome = await pumpWithIdleBound(
    coalesceReadyEvents(replay),
    streamIdleMs(context.execution),
    idle,
    async (envelope) => {
      idle.arm()
      if (endsProviderRun(envelope.event)) idle.settle(resultIdleMs(context.execution))
      const result = await context.ingestRuntimeEvent(envelope)
      // A newly committed event proves the stream re-attached; a re-sent duplicate proves less.
      if (result.accepted) attached()
      if (result.accepted && envelope.event.type === 'final') sawTerminal = true
      else if (result.accepted) await resumeLiveStatus(context, runId)
      return 'continue' as const
    },
  )
  return sawTerminal ? 'stopped' : outcome
}

/** A replayed event proves the run live again; a status read alone does not. */
async function resumeLiveStatus(context: ReplayPort, runId: string): Promise<void> {
  const run = context.findRun(runId)
  if (run.status !== 'reconnecting') return
  const waiting = run.interactions.some((interaction) => interaction.status === 'pending')
  await context.commitAndWait({
    kind: 'run.status.changed',
    runId: run.id,
    status: waiting ? 'waiting' : 'running',
    detail: 'provider stream re-attached',
  })
}

type ProviderVerdict =
  | { readonly kind: 'live'; readonly status: string }
  | { readonly kind: 'terminal' }
  | {
      readonly kind: 'lost' | 'unreachable' | 'unanswered' | 'unknown'
      readonly detail: string
      readonly cause?: unknown
    }

/**
 * A provider that refuses connections may be restarting with the run intact: CLI Bridge
 * continues a turn after its own restart, and listens again 1.8 s after a SIGKILL (measured
 * 2026-11-15, kill to listening). Braid asks again, pausing 250 ms doubling to 2 s, for up to
 * 30 s from the first refusal: room for a supervised restart and its startup, while a provider
 * that never returns still settles as unknown within the 45 s stream-idle bound.
 */
const UNREACHABLE_WINDOW_MS = 30_000
const UNREACHABLE_FIRST_PAUSE_MS = 250
const UNREACHABLE_MAX_PAUSE_MS = 2_000

/** A refused connection or a provider that is not ready yet: neither says anything about the run. */
function mayAnswerSoon(error: unknown): boolean {
  return isProviderUnreachable(error) || isProviderNotReady(error)
}

/**
 * How long Braid asks a provider again. One that answers "not ready" is there, on a host too busy
 * to answer its own health check, so it gets the dispatch limit from the first such failure. A
 * refused connection keeps its own window, counted from the last time the provider answered.
 */
class ProviderReachability {
  #since: number | undefined
  #refusedSince: number | undefined
  #notReady = false
  #pause = UNREACHABLE_FIRST_PAUSE_MS

  constructor(readonly notReadyMs: number) {}

  /** Waits before the next attempt; false once the window is spent or the run was aborted. */
  async wait(signal: AbortSignal | undefined, cause: unknown): Promise<boolean> {
    const now = performance.now()
    this.#since ??= now
    if (isProviderNotReady(cause)) {
      this.#notReady = true
      this.#refusedSince = undefined
    } else if (isProviderUnreachable(cause)) this.#refusedSince ??= now
    const remaining = Math.min(
      this.#since + (this.#notReady ? this.notReadyMs : UNREACHABLE_WINDOW_MS) - now,
      (this.#refusedSince ?? now) + UNREACHABLE_WINDOW_MS - now,
    )
    if (remaining <= 0 || signal?.aborted === true) return false
    const pause = Math.min(this.#pause, remaining)
    this.#pause = Math.min(this.#pause * 2, UNREACHABLE_MAX_PAUSE_MS)
    try {
      await sleep(pause, undefined, signal === undefined ? {} : { signal })
    } catch {
      return false
    }
    return true
  }

  /** True from the first refused connection until replay commits an event again. */
  get active(): boolean {
    return this.#since !== undefined
  }

  reset(): void {
    this.#since = undefined
    this.#refusedSince = undefined
    this.#notReady = false
    this.#pause = UNREACHABLE_FIRST_PAUSE_MS
  }
}

/**
 * A status read that outlives its deadline says the provider is slow, not that the run is gone:
 * a CLI Bridge storing a long reasoning stream recorded an OpenCode event 42 s after it happened
 * (camera run, 2026-12-15) while its run went on. Braid asks again until one stream idle bound
 * has passed since the first unanswered read; each read keeps its own deadline.
 */
class StatusPatience {
  #since: number | undefined

  constructor(readonly windowMs: number) {}

  again(): boolean {
    const now = performance.now()
    this.#since ??= now
    return now - this.#since < this.windowMs
  }

  reset(): void {
    this.#since = undefined
  }
}

/**
 * Time since the provider last showed the run alive: its last event Braid received, or the start
 * of this reconnect when Braid watched none, as after a restart or a detach, since Braid cannot
 * vouch for silence while it was away. A replayed event that commits starts it again.
 */
class ProviderSilence {
  #since: number
  #reported = false

  constructor(since = performance.now()) {
    this.#since = since
  }

  lasted(limitMs: number): boolean {
    return performance.now() - this.#since >= limitMs
  }

  /** True once in each silence, when it has lasted `limitMs`. */
  due(limitMs: number): boolean {
    if (this.#reported || !this.lasted(limitMs)) return false
    this.#reported = true
    return true
  }

  reset(): void {
    this.#since = performance.now()
    this.#reported = false
  }
}

/**
 * The tool call the runner started and has not answered, read from the run's own tool parts: a
 * call whose result shares its id turns into that result, and a call without an id is open while
 * no tool result follows it. Undefined when no tool is running.
 */
function runningTool(context: ReplayPort, runId: string): string | undefined {
  const messages = context.currentState().messages
  const message = messages.findLast((item) => item.runId === runId && item.role !== 'user')
  let identified: string | undefined
  let latest: string | undefined
  for (const part of message?.parts ?? []) {
    if (part.kind === 'tool-result') latest = undefined
    if (part.kind !== 'tool-call' || part.status !== 'running') continue
    latest = part.toolName ?? 'tool'
    if (part.callId !== undefined) identified ??= latest
  }
  return identified ?? latest
}

function awaitsPerson(context: ReplayPort, runId: string): boolean {
  const run = context.findRun(runId)
  return run.interactions.some((interaction) => interaction.status === 'pending')
}

/** Says on a run that stays open why its runner's silence is no longer ordinary. */
async function reportSilence(context: ReplayPort, runId: string, detail: string): Promise<void> {
  const { lastCursor } = context.findRun(runId)
  await commitWhile(
    context,
    [
      {
        kind: 'run.reconnecting',
        runId,
        ...(lastCursor === undefined ? {} : { after: lastCursor }),
        detail,
      },
    ],
    // Only a run still reconnecting: a cancel, detach or replayed event moved the run on.
    whileRunStatus(runId, (status) => status === 'reconnecting'),
  )
}

/**
 * Recovery sends a message its provider never got, unless the person has withdrawn it since, or
 * the run already ended as unknown: its line says that Braid does not send the message again, so
 * `/reconcile` only asks. `/reconnect` puts the run back to `reconnecting`, and then it may.
 */
function recoveryContext(context: ReplayPort, run: BraidRun): RetainedExecutionRecoveryContext {
  const withdrawn =
    run.status === 'unknown' ||
    context.ledger.isExplicitlyCancelled(run.id) ||
    context.ledger.controlForRun(run.id, 'cancel') !== undefined ||
    !isLastOnBranch(context, run)
  const sent = context.ledger.operationForRun(run.id)?.request
  return {
    ...retainedExecutionRecoveryContext(run, context.currentState().workspace),
    ...(sent === undefined ? {} : { sent: { profile: sent.profile, text: sent.text } }),
    ...(withdrawn ? { withdrawn } : {}),
  }
}

/** Ask the provider about the exact run before replaying or giving up on it. */
async function probeProvider(
  context: ReplayPort,
  runId: string,
  signal: AbortSignal,
): Promise<ProviderVerdict> {
  const run = context.findRun(runId)
  if (!run.capabilities.controls.status || !context.execution.status)
    return { kind: 'lost', detail: 'the provider cannot report run status' }
  let snapshot: ProviderRunSnapshot | null | typeof STALLED
  try {
    snapshot = await withinDeadline(
      context.execution.status({
        runId: run.id,
        ...(run.providerSessionId === undefined
          ? {}
          : { providerSessionId: run.providerSessionId }),
        ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
        ...recoveryContext(context, run),
        signal,
        statusOnly: true,
      }),
      statusTimeoutMs(context.execution),
    )
  } catch (error) {
    // Provider text is redacted and bounded before it accompanies Braid's own plain reason.
    const failure = runtimeFailure(error, '')
    return {
      kind: mayAnswerSoon(error) ? 'unreachable' : 'lost',
      cause: error,
      detail:
        failure.cause !== undefined
          ? `status read failed: ${failure.text}`
          : failure.code === ''
            ? 'status read failed'
            : `status read failed (${failure.code})`,
    }
  }
  if (snapshot === STALLED) return { kind: 'unanswered', detail: 'the status read timed out' }
  if (snapshot === null) return { kind: 'lost', detail: 'the provider has no record of the run' }
  if (
    snapshot.runId !== run.id ||
    (run.providerSessionId !== undefined && snapshot.sessionId !== run.providerSessionId)
  )
    return { kind: 'lost', detail: 'the provider reported a different run' }
  if (snapshot.status === 'unknown')
    return {
      kind: 'unknown',
      detail: safeSnapshotDetail(snapshot.detail, 'the provider state is unknown'),
    }
  return context.isTerminal(snapshot.status)
    ? { kind: 'terminal' }
    : { kind: 'live', status: snapshot.status }
}

/** An ended run whose status-only read carries neither its result nor its failure. */
function awaitsResult(context: ReplayPort, snapshot: ProviderRunSnapshot | null): boolean {
  if (snapshot === null || !context.isTerminal(snapshot.status)) return false
  if (snapshot.status !== 'completed' && snapshot.status !== 'failed') return false
  return snapshot.finalText === undefined && snapshot.error === undefined
}

async function commitUnknownIfLive(
  context: ReplayPort,
  runId: string,
  detail: string,
): Promise<void> {
  await commitWhile(
    context,
    [{ kind: 'run.unknown', runId, detail }],
    whileRunStatus(runId, (status) => !context.isTerminal(status) || status === 'unknown'),
  )
}

export async function reconcileRun(
  context: ReplayPort,
  input: RecoveryReconcileInput,
): Promise<BraidState> {
  const run = context.findRun(input.runId)
  // A status read can take minutes, and the run's stream keeps applying meanwhile, so each write
  // below holds only on the state it applies to, never on `run` as read here.
  const live = whileRunStatus(run.id, (status) => !context.isTerminal(status))
  const liveOrUnknown = whileRunStatus(
    run.id,
    (status) => !context.isTerminal(status) || status === 'unknown',
  )
  const unknownEvent = (detail: string): BraidEvent => ({
    kind: 'run.unknown',
    runId: run.id,
    detail: withPriorFailure(input.priorFailureDetail, detail),
  })
  if (!run.capabilities.controls.status || !context.execution.status) {
    await commitWhile(
      context,
      [unknownEvent('the execution path cannot reconcile provider state')],
      live,
    )
    return structuredClone(context.currentState())
  }
  const status = context.execution.status.bind(context.execution)
  const read = (statusOnly: boolean) =>
    status({
      runId: run.id,
      ...(run.providerSessionId === undefined ? {} : { providerSessionId: run.providerSessionId }),
      ...(run.controlRef === undefined ? {} : { controlRef: run.controlRef }),
      ...recoveryContext(context, run),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(statusOnly ? { statusOnly } : {}),
    })
  const reachability = new ProviderReachability(dispatchLimitMs(context.execution))
  let snapshot: ProviderRunSnapshot | null | typeof STALLED
  let stalledRead = 'the provider status read timed out'
  for (;;) {
    try {
      // The same deadline as the watchdog's probe: a status read that never answers is a lost
      // provider, so a reconnect or reconcile cannot wait on it forever.
      snapshot = await withinDeadline(read(true), statusTimeoutMs(context.execution))
      // A provider can build an ended run's result by reading the whole run again (the CLI
      // Bridge provider replays every event since the first), which can outlast a status read.
      // Its run already answered as ended, so only that read gets the longer result bound.
      if (snapshot !== STALLED && awaitsResult(context, snapshot)) {
        stalledRead = 'the provider result read timed out'
        snapshot = await withinDeadline(read(false), resultIdleMs(context.execution))
      }
      break
    } catch (error) {
      if (mayAnswerSoon(error) && (await reachability.wait(input.signal, error))) continue
      await commitWhile(
        context,
        [
          unknownEvent(
            `provider status read failed: ${runtimeFailure(error, 'RUNTIME_STATUS_ERROR').text}`,
          ),
        ],
        live,
      )
      return structuredClone(context.currentState())
    }
  }
  if (snapshot === STALLED) {
    await commitWhile(context, [unknownEvent(stalledRead)], live)
    return structuredClone(context.currentState())
  }
  if (!snapshot) {
    await commitWhile(context, [unknownEvent('the provider returned no run record')], liveOrUnknown)
    return structuredClone(context.currentState())
  }
  if (
    snapshot.runId !== run.id ||
    (run.providerSessionId !== undefined && snapshot.sessionId !== run.providerSessionId)
  ) {
    await commitWhile(
      context,
      [unknownEvent('provider reconciliation returned no matching run identity')],
      liveOrUnknown,
    )
    return structuredClone(context.currentState())
  }
  const reconnecting = await commitWhile(
    context,
    [
      {
        kind: 'run.reconnecting',
        runId: run.id,
        ...(run.lastCursor === undefined ? {} : { after: run.lastCursor }),
      },
    ],
    liveOrUnknown,
  )
  const reconciliationFrom = context.findRun(run.id).status
  // The run's own stream can end it between the reconnect and this read.
  if (!reconnecting || (context.isTerminal(reconciliationFrom) && reconciliationFrom !== 'unknown'))
    return structuredClone(context.currentState())
  const unchanged = whileRunStatus(run.id, (status) => status === reconciliationFrom)
  const evidence = canonicalDigest({
    runId: run.id,
    sessionId: snapshot.sessionId ?? null,
    cursor: snapshot.cursor ?? null,
    status: snapshot.status,
  })
  const reconciled: BraidEvent = {
    kind: 'run.reconciled',
    runId: run.id,
    status: snapshot.status,
    from: reconciliationFrom,
    to: snapshot.status,
    evidence,
    ...(snapshot.detail === undefined
      ? {}
      : { detail: safeSnapshotDetail(snapshot.detail, 'RUNTIME_RECONCILIATION_STATUS') }),
  }
  if (snapshot.status === 'unknown') {
    await commitWhile(
      context,
      [unknownEvent(safeSnapshotDetail(snapshot.detail, 'the provider state is unknown'))],
      unchanged,
    )
  } else if (context.isTerminal(snapshot.status)) {
    const finished: BraidEvent = {
      kind: 'run.finished',
      runId: run.id,
      status: snapshot.status,
      finalText: safeSnapshotText(snapshot.finalText),
      usage: safeSnapshotUsage(snapshot.usage, {
        input: run.inputTokens,
        output: run.outputTokens,
      }),
      ...snapshotFailure(snapshot, 'RUNTIME_RECONCILIATION_ERROR', 'RUNTIME_RECONCILIATION_STATUS'),
    }
    await commitWhile(
      context,
      run.status === 'unknown' ? [reconciled, finished] : [finished],
      unchanged,
    )
  } else if (snapshot.status !== reconciliationFrom) {
    await commitWhile(context, [reconciled], unchanged)
  }
  return structuredClone(context.currentState())
}
